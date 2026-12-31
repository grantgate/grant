// SPDX-License-Identifier: Apache-2.0
// Judging a queued run again before it is sent, on SQLite. Each condition is broken on its own.
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    answer,
    approver,
    evaluate,
    exec,
    grant,
    ids,
    orgId,
    person,
    projectId,
    publish,
    releaseId,
    requester,
    requestTime,
    rev,
    rows,
    type Store,
    scope,
    setUp,
    start,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { LONGEST_PUT_OFF_MS, preflightRunDispatch, SEND_WITHIN_MS } from './run-dispatch-preflight.ts'
import { budget, COSTLY } from './work-budget.fixtures.ts'

vi.mock('@grantgate/core', async (original) =>
    (await import('./work-budget.fixtures.ts')).budgetedCore(original)
)

const rule = (id: string, when: string, outcomes: object) => ({
    id,
    name: id,
    when,
    // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
    then: outcomes,
    reason: 'Release rule'
})

type Patch = { action?: object; environment?: object; project?: object; rules?: object[] }
/** A publish of the settings the runs here are admitted under, with `patch` changed. */
const republish = ({ action, environment, ...rest }: Patch = {}) =>
    publish({
        ...rest,
        action: { guards: {}, ...action },
        // Written out in every publish, so that each resolves the same approval defaults.
        environment: { policies: {}, ...environment }
    })

const needsOne = { guards: { approvals: { required: 1 } } }
/** A run that waited for its one approval; `meanwhile` runs before the approval is given. */
async function approved(meanwhile: () => unknown = () => {}, patch: Patch = { action: needsOne }) {
    await republish(patch)
    const runId = (await answer(start())).run?.id as string
    await meanwhile()
    const judged = await evaluate(approver, runId, 'approved')
    if (judged.kind !== 'ready' || judged.status !== 'queued') throw new Error(judged.kind)
    const timeWindow = { from: 0, until: Number.MAX_SAFE_INTEGER }
    const completion = { ...judged.completion, timeWindow, dispatchJobId: ids.next() }
    expect(await store.completeRunApproval(scope, { ...judged.evidence, ...completion })).toBe('recorded')
    return runId
}

/** A run queued by its requester, under `patch`. */
async function queued(patch: Patch = {}, by = requester, body: object = {}) {
    await republish(patch)
    const started = await answer(start(by, body))
    expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })
    return started.run?.id as string
}

const judge = async (runId: string, override: Partial<Store> = {}) => {
    const verdict = await preflightRunDispatch({ store: { ...store, ...override } }, scope, runId)
    if (verdict.kind !== 'refused') return verdict
    // Whatever it refuses with is read by a person in their language, and says no more there.
    expect(untold(verdict)).toEqual([])
    const { words: _, ...refusal } = verdict

    return refusal
}
/** The database's clock at `instant`, for a run that became due just then: its age is not what is tried. */
const databaseAt = (instant: string | number): Partial<Store> => ({
    databaseTime: async () => new Date(instant),
    getRunAdmission: async (org, id) => {
        const admission = await store.getRunAdmission(org, id)
        return admission && { ...admission, dispatchAt: new Date(instant) }
    }
})
const refused = (runId: string, code: string, message: string, instant?: string) => ({
    kind: 'refused',
    runId,
    expectedVersion: 1,
    code,
    message,
    ...(instant && { instant })
})
const sends = expect.objectContaining({ kind: 'send' })
const refusedAs = (code: string) => expect.objectContaining({ kind: 'refused', code })

async function updateRelease(set: Parameters<Store['updateRelease']>[1]['set']) {
    const current = await store.getRelease(scope, releaseId)
    const update = {
        id: releaseId,
        expected: { rowVersion: current?.rowVersion ?? 0 },
        set,
        now: requestTime
    }
    expect(await store.updateRelease(scope, update, { events: [], jobs: [] })).toBeDefined()
}

async function connection(overrides: Partial<Parameters<Store['createConnection']>[0]> = {}) {
    const id = ids.next()
    await store.createConnection({
        id,
        orgId,
        kind: 'github',
        name: 'Acme GitHub',
        config: {},
        connectorVersion: '0.0.0',
        createdBy: requester,
        now: requestTime,
        secrets: [],
        ...overrides
    })
    return id
}
const onGitHub = (connectionId?: string) => ({
    executor: {
        kind: 'github.workflow_dispatch',
        ...(connectionId && { connection: connectionId }),
        config: { workflow: 'deploy.yml' }
    }
})

beforeEach(setUp)
afterEach(tearDown)

describe('a queued run that may be sent', () => {
    it('gives the admitted settings, the live release and what the claim is bound to', async () => {
        const runId = await queued()
        const admitted = rev
        // Cosmetic changes are not run settings.
        await republish({ action: { label: 'Ship it', description: 'Now with words' } })

        // No calendar policy here: the claim is bound to the minute judged all the same, since a rule may
        // read the time.
        expect(await judge(runId, databaseAt('2030-01-07T09:00:30.500Z'))).toEqual({
            kind: 'send',
            run: expect.objectContaining({ id: runId, number: 1, version: 1 }),
            snapshot: expect.objectContaining({
                admission: expect.objectContaining({ configRevisionId: admitted, releaseRevision: 1 }),
                action: expect.objectContaining({ id: 'ship', label: 'Ship' })
            }),
            project: expect.objectContaining({ id: projectId, publishedRevisionId: rev }),
            release: expect.objectContaining({ id: releaseId, revision: 1 }),
            connection: null,
            deploymentRuns: [],
            now: new Date('2030-01-07T09:00:30.500Z'),
            calendar: expect.objectContaining({ frozen: false }),
            claim: {
                expectedVersion: 1,
                timeWindow: {
                    from: Date.parse('2030-01-07T09:00:00Z'),
                    until: Date.parse('2030-01-07T09:01:00Z')
                },
                evidence: {
                    orgId,
                    projectId,
                    releaseId,
                    releaseRevision: 1,
                    releaseRowVersion: 1,
                    actionId: 'ship',
                    environmentId: 'staging',
                    publishedRevisionId: rev,
                    rerun: 'after_failure',
                    connection: null
                }
            }
        })
    })

    it('sends an approved run with the approvals it got', async () => {
        const runId = await approved()
        // A rule that asks for an approval asks no more than the run already has.
        await republish({ action: needsOne, rules: [rule('gate', 'true', { requireApproval: ['ship'] })] })

        expect(await judge(runId)).toMatchObject({ kind: 'send', claim: { expectedVersion: 2 } })
    })

    it('sends a run of an action without an environment', async () => {
        const availability = { releaseTypes: ['web'], environments: [] }
        const runId = await queued({ action: { availability } }, requester, { environmentId: null })

        expect(await judge(runId)).toMatchObject({
            kind: 'send',
            claim: { timeWindow: { until: expect.any(Number) }, evidence: { environmentId: null } }
        })
    })

    it('sends under a rule that only warns or recommends', async () => {
        const runId = await queued()
        await republish({ rules: [rule('careful', 'true', { warn: ['ship'], recommend: 'ship' })] })

        expect(await judge(runId)).toEqual(sends)
    })
})

describe('what the claim is bound to of the release’s other runs', () => {
    const bound = async (rules: object[]) => {
        const runId = await queued({ rules })
        const judged = await judge(runId)
        if (judged.kind !== 'send') throw new Error(judged.kind)
        return judged.claim.evidence.deploymentRuns
    }

    it('is those that count, this one left out, where a rule reads where the release is deployed', async () => {
        const reads = rule('staged', "release.deployments.staging.status != 'succeeded'", {
            recommend: 'ship'
        })

        expect(await bound([reads])).toEqual([])
    })

    it('are read again when it is sent: a rule that waited for staging lets it go', async () => {
        const gate = rule(
            'gate',
            "environment.id == 'production' && release.deployments.staging.status != 'succeeded'",
            { disable: ['ship'] }
        )
        const availability = { releaseTypes: ['web'], environments: ['staging', 'production'] }
        const patch = {
            environments: [{ id: 'production', name: 'Production' }],
            action: { availability, rerun: 'always' },
            rules: [gate]
        }
        const staged = await queued(patch)
        exec(
            "UPDATE run SET status = 'succeeded', callback_token_hash = 'h', finished_at = ? WHERE id = ?",
            '2026-01-05T09:30:00.000Z',
            staged
        )
        const runId = await queued(patch, requester, { environmentId: 'production' })

        expect(await judge(runId)).toEqual(sends)
    })

    it('is nothing where no condition reads them', async () => {
        expect(await bound([])).toBeUndefined()
    })
})

describe('a run there is nothing to send of', () => {
    it('is not there for this organization', async () => {
        const runId = await queued()

        expect(await judge(ids.next())).toEqual({ kind: 'gone', status: 'missing' })
        expect(await preflightRunDispatch({ store }, { orgId: ids.next() }, runId)).toEqual({
            kind: 'gone',
            status: 'missing'
        })
    })

    it.each([
        ['has been cancelled', "status = 'cancelled'", 'cancelled'],
        ['is running', "status = 'running'", 'running'],
        ['may already have been sent', 'dispatch_uncertain = 1', 'uncertain']
    ])('when it %s', async (_case, change, status) => {
        const runId = await queued()
        exec(`UPDATE run SET ${change}`)

        expect(await judge(runId)).toEqual({ kind: 'gone', status })
    })
})

describe('a read that fails', () => {
    it.each([
        'getRunDetail',
        'getProject',
        'getRunAdmission',
        'getRevision',
        'getDispatchState',
        'getRelease',
        'databaseTime',
        'listApprovalCandidates',
        'getConnection'
    ] as const)('gives no verdict when %s fails, and keeps its text out of the log', async (read) => {
        const runId = await queued({ action: onGitHub(await connection()) })
        const before = await store.getRunDetail(runId)
        const log = { error: vi.fn() }
        const override = {
            [read]: async () => {
                throw new Error('driver text with token=abc123')
            }
        }

        expect(await preflightRunDispatch({ store: { ...store, ...override }, log }, scope, runId)).toEqual({
            kind: 'retry',
            reason: 'unavailable'
        })
        expect(await store.getRunDetail(runId)).toEqual(before)
        expect(log.error).toHaveBeenCalledOnce()
        expect(String(log.error.mock.calls[0])).toContain(runId)
        expect(String(log.error.mock.calls[0])).not.toContain('abc123')
    })
})

describe('a release that cannot be read again', () => {
    // It is read a second time only before a run is refused.
    it('gives no verdict rather than refuse a run on what may have changed', async () => {
        const runId = await queued()
        await updateRelease({ revision: 2 })
        const log = { error: vi.fn() }
        const getReleaseSummary = async () => {
            throw new Error('driver text with token=abc123')
        }

        expect(await judge(runId)).toEqual(refusedAs('dispatch_release_changed'))
        expect(
            await preflightRunDispatch({ store: { ...store, getReleaseSummary }, log }, scope, runId)
        ).toEqual({ kind: 'retry', reason: 'unavailable' })
        expect(String(log.error.mock.calls[0])).not.toContain('abc123')
    })
})

describe('a run that has been due for a long time', () => {
    const iso = (instant: number) => new Date(instant).toISOString()
    const dueOf = async (runId: string) =>
        (await store.getRunAdmission(scope, runId))?.dispatchAt?.getTime() as number
    /** The database's clock at `instant`, with the run's own times as stored. */
    const judgedAt = (runId: string, instant: number) =>
        judge(runId, { databaseTime: async () => new Date(instant) })
    const tooOld = (runId: string, since: number) =>
        refused(
            runId,
            'dispatch_expired',
            `This run has been waiting to be sent since ${iso(since)}, longer than the 60 minutes Grant keeps a run, so it was not sent. Request the run again if it is still wanted.`,
            iso(since)
        )
    const putOffTo = (instant: number) =>
        exec('UPDATE run SET executor_state = ?', JSON.stringify({ retryNotBeforeMs: instant }))

    it('is refused with the id of why, and the time its sentence names', async () => {
        const runId = await queued()
        const due = await dueOf(runId)
        const databaseTime = async () => new Date(due + SEND_WITHIN_MS + 1)

        const verdict = await preflightRunDispatch({ store: { ...store, databaseTime } }, scope, runId)

        expect(verdict).toMatchObject({
            words: { id: 'failure.waited_too_long', params: { sinceAt: iso(due), minutes: 60 } }
        })
    })

    it.each([
        ['just under', -1, true],
        ['exactly at', 0, true],
        ['just over', 1, false]
    ])('is judged %s the limit', async (_case, past, sent) => {
        const runId = await queued()
        const due = await dueOf(runId)

        expect(await judgedAt(runId, due + SEND_WITHIN_MS + past)).toEqual(sent ? sends : tooOld(runId, due))
    })

    it('counts from the last approval, not from when it was asked for', async () => {
        const dayAgo = iso(Date.now() - 24 * 60 * 60_000)
        const runId = await approved(() =>
            exec('UPDATE run SET created_at = ?, updated_at = ?', dayAgo, dayAgo)
        )
        const due = await dueOf(runId)

        expect(await judgedAt(runId, due + SEND_WITHIN_MS)).toEqual(sends)
        expect(await judgedAt(runId, due + SEND_WITHIN_MS + 1)).toEqual(refusedAs('dispatch_expired'))
    })

    it('counts from the time Grant put a retry off to', async () => {
        const runId = await queued()
        const retryAt = (await dueOf(runId)) + 30 * 60_000
        putOffTo(retryAt)

        expect(await judgedAt(runId, retryAt + SEND_WITHIN_MS)).toEqual(sends)
        expect(await judgedAt(runId, retryAt + SEND_WITHIN_MS + 1)).toEqual(tooOld(runId, retryAt))
    })

    it.each([
        ['no more than', 0, true],
        ['more than', 1, false]
    ])('may be put off by %s the limit at once', async (_case, past, sent) => {
        const runId = await queued()
        const now = await dueOf(runId)
        const until = now + LONGEST_PUT_OFF_MS + past
        putOffTo(until)

        expect(await judgedAt(runId, now)).toEqual(
            sent
                ? sends
                : refused(
                      runId,
                      'dispatch_expired',
                      `The provider asked Grant to wait until ${iso(until)} before trying this run again, which is longer than the 60 minutes Grant keeps a run, so it was not sent. Request the run again after that time.`,
                      iso(until)
                  )
        )
    })

    it('leaves a retry time that is no time to dispatchRun', async () => {
        const runId = await queued()
        putOffTo(1e300)

        expect(await judge(runId)).toEqual(sends)
    })

    it('counts from when it was asked for if no time it became due was stored', async () => {
        const runId = await queued()
        exec('UPDATE run SET dispatch_at = NULL')
        const askedAt = (await store.getRunDetail(runId))?.createdAt.getTime() as number

        expect(await judgedAt(runId, askedAt + SEND_WITHIN_MS + 1)).toEqual(tooOld(runId, askedAt))
    })

    it('is named as too old, whatever else has changed since', async () => {
        const runId = await queued()
        const due = await dueOf(runId)
        await updateRelease({ status: 'superseded' })

        expect(await judgedAt(runId, due + SEND_WITHIN_MS + 1)).toEqual(tooOld(runId, due))
    })
})

describe('the stored run and its project', () => {
    const unreadable =
        'The settings this run was started with could not be read, so it was not sent. Start a new run. If that fails the same way, ask a Grant administrator to check the stored configuration revisions.'

    it.each([
        ['is older than the full snapshot', 'UPDATE run SET config_revision_id = NULL'],
        ['holds inputs that are no map', "UPDATE run SET inputs = '[1]'"],
        [
            'was admitted under a revision that no longer matches its hash',
            'UPDATE config_revision SET document_hash = id'
        ]
    ])('is not sent when the run %s', async (_case, change) => {
        const runId = await queued()
        exec(change)

        expect(await judge(runId)).toEqual(refused(runId, 'dispatch_snapshot_unreadable', unreadable))
    })

    const gone =
        'The project of this run is archived or no longer in this organization, so this run was not sent. If the project should be in use, restore it and start a new run.'

    it.each<[string, () => unknown]>([
        ['is archived', () => exec('UPDATE project SET archived_at = created_at')],
        ['moved to another organization', () => exec('UPDATE project SET org_id = ?', ids.next())]
    ])('is not sent when its project %s', async (_case, change) => {
        const runId = await queued()
        change()

        expect(await judge(runId)).toEqual(refused(runId, 'dispatch_project_unavailable', gone))
    })

    it('gives no verdict when the run is no longer found of its target', async () => {
        const runId = await queued()

        expect(await judge(runId, { getDispatchState: async () => undefined })).toEqual({
            kind: 'retry',
            reason: 'changed'
        })
    })

    it('is not sent when its project is gone', async () => {
        const runId = await queued()

        expect(await judge(runId, { getProject: async () => undefined })).toEqual(
            refused(runId, 'dispatch_project_unavailable', gone)
        )
    })
})

describe('the published configuration', () => {
    it('is not trusted when it does not match its hash', async () => {
        const runId = await queued()
        await republish()
        exec('UPDATE config_revision SET document_hash = id WHERE id = ?', rev)

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_config_invalid',
                'The published configuration could not be verified, so this run was not sent. Ask a project builder to publish the configuration again, then start a new run.'
            )
        )
    })

    it('gives no verdict when it is published over while being read', async () => {
        const runId = await queued()
        const old = rev
        await republish()
        let reads = 0
        const getProject: Store['getProject'] = async (id) => {
            const project = await store.getProject(id)
            return project && ++reads === 1 ? { ...project, publishedRevisionId: old } : project
        }

        expect(await judge(runId, { getProject })).toEqual({ kind: 'retry', reason: 'changed' })
    })

    it('has to hold the action still', async () => {
        const runId = await queued()
        await republish({ action: { id: 'other' } })

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_action_removed',
                'The action `ship` is no longer in the published configuration, so this run was not sent. Start a new run with an action the project still has.'
            )
        )
    })

    it('has to hold the environment still', async () => {
        const runId = await queued()
        const availability = { releaseTypes: ['web'], environments: ['qa'] }
        await republish({ action: { availability }, environment: { id: 'qa' } })

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_environment_removed',
                'The environment `staging` is no longer in the published configuration, so this run was not sent. Start a new run for an environment the project still has.'
            )
        )
    })

    it.each<[string, object]>([
        ['executor', { executor: { kind: 'manual.checklist', config: { items: ['Check'] } } }],
        ['mapping', { mapping: { tag: '{{ release.tag }}' } }],
        ['inputs', { inputs: [{ key: 'note', type: 'text', label: 'Note' }] }],
        ['guards', { guards: { reasonRequired: true } }],
        ['lock', { lock: { scope: 'release' } }],
        ['rerun rule', { rerun: 'always' }],
        ['result', { result: { timeout: '3h' } }],
        ['style', { style: 'danger' }],
        [
            'availability',
            {
                availability: {
                    releaseTypes: ['web'],
                    environments: ['staging'],
                    releaseStatuses: ['failed']
                }
            }
        ]
    ])('has to keep the action’s %s', async (_case, action) => {
        const runId = await queued()
        await republish({ action })

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_action_changed',
                'The settings of the action `ship` were changed and published after this run was started, so it was not sent. Review the action, then start a new run.'
            )
        )
    })

    it.each<[string, object]>([
        ['is now protected', { protected: true }],
        ['now needs approvals', { policies: { approvals: { required: 1 } } }],
        ['now needs a fresh sign-in', { policies: { stepUp: true } }]
    ])('refuses a run whose environment %s', async (_case, environment) => {
        const runId = await queued()
        await republish({ environment })

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_environment_changed',
                'The protection or approval settings of the environment `staging` were changed and published after this run was started, so it was not sent. Start a new run.'
            )
        )
    })
})

describe('the live release', () => {
    it('has to be in the project still', async () => {
        const runId = await queued()
        exec('UPDATE release SET project_id = ?', ids.next())

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_release_missing',
                'The release of this run is no longer in the project, so it was not sent. Start a new run for a current release.'
            )
        )
    })

    it('has to be at the revision that was admitted', async () => {
        const runId = await queued()
        await updateRelease({ revision: 2 })

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_release_changed',
                'The release was built or announced again after this run was started (revision 1, now 2), so it was not sent. Check the release, then start a new run.'
            )
        )
    })

    it.each(['building', 'failed', 'superseded'] as const)(
        'may not be %s for this action',
        async (status) => {
            const runId = await queued()
            await updateRelease({ status })

            expect(await judge(runId)).toEqual(
                refused(
                    runId,
                    'dispatch_release_unavailable',
                    `The release is now ${status}, and the action \`ship\` is not available for it, so this run was not sent. Start a new run for a release the action allows.`
                )
            )
        }
    )

    it('may have any status the action allows', async () => {
        const availability = {
            releaseTypes: ['web'],
            environments: ['staging'],
            releaseStatuses: ['ready', 'superseded']
        }
        const runId = await queued({ action: { availability } })
        await updateRelease({ status: 'superseded' })

        expect(await judge(runId)).toEqual(sends)
    })
})

describe('the calendar of the environment now', () => {
    const holiday = { id: 'd', reason: 'Holiday', start: '2030-01-07T10:00:00Z', end: '2030-01-07T11:00:00Z' }
    const weekly = { id: 'w', reason: 'Weekly', cron: '0 9 * * MON', duration: '1h' }
    const officeHours = { days: { mon: [['09:00', '17:00']] } }
    const governed = async (policies: object, patch: Patch = {}) => {
        const runId = await queued()
        await republish({ ...patch, environment: { policies } })
        return runId
    }
    const frozen = (runId: string, reason: string, until: string) =>
        refused(
            runId,
            'dispatch_frozen',
            `The environment \`staging\` is frozen until ${until} (${reason}), so this run was not sent. Start a new run after the freeze ends.`,
            until
        )
    const closed = (runId: string) =>
        refused(
            runId,
            'dispatch_outside_business_hours',
            'It is outside the business hours of the environment `staging`, so this run was not sent. Start a new run during its business hours.'
        )

    it.each([
        ['2030-01-07T09:59:59.999Z', false],
        ['2030-01-07T10:00:00.000Z', true],
        ['2030-01-07T10:59:59.999Z', true],
        ['2030-01-07T11:00:00.000Z', false]
    ])('holds a freeze date from its start to its end: %s', async (at, held) => {
        const runId = await governed({ freezeDates: [holiday] })

        expect(await judge(runId, databaseAt(at))).toEqual(
            held ? frozen(runId, 'Holiday', '2030-01-07T11:00:00.000Z') : sends
        )
    })

    it.each([
        ['2030-01-07T08:59:59.999Z', false],
        ['2030-01-07T09:00:00.000Z', true],
        ['2030-01-07T09:59:59.999Z', true],
        ['2030-01-07T10:00:00.000Z', false]
    ])('holds a weekly freeze from its start to its end: %s', async (at, held) => {
        const runId = await governed({ freeze: [weekly] })

        expect(await judge(runId, databaseAt(at))).toEqual(
            held ? frozen(runId, 'Weekly', '2030-01-07T10:00:00.000Z') : sends
        )
    })

    it.each([
        ['2030-01-07T08:59:59.999Z', true],
        ['2030-01-07T09:00:00.000Z', false],
        ['2030-01-07T16:59:59.999Z', false],
        ['2030-01-07T17:00:00.000Z', true]
    ])('holds a run outside business hours: %s', async (at, held) => {
        const runId = await governed({ businessHours: officeHours })

        expect(await judge(runId, databaseAt(at))).toEqual(held ? closed(runId) : sends)
    })

    it('reads them in the time zone of the project', async () => {
        const runId = await governed(
            { businessHours: officeHours },
            { project: { timezone: 'Asia/Bangkok' } }
        )

        expect(await judge(runId, databaseAt('2030-01-07T02:00:00Z'))).toEqual(sends)
        expect(await judge(runId, databaseAt('2030-01-07T10:00:00Z'))).toEqual(closed(runId))
    })

    it('binds the claim to the time for which the answer holds', async () => {
        const runId = await governed({ businessHours: officeHours })

        expect(await judge(runId, databaseAt('2030-01-07T09:00:30Z'))).toMatchObject({
            kind: 'send',
            claim: {
                timeWindow: {
                    from: Date.parse('2030-01-07T09:00:00Z'),
                    until: Date.parse('2030-01-07T09:01:00Z')
                }
            }
        })
    })

    it('is not read as open when it cannot be read', async () => {
        const runId = await governed({ freeze: [weekly] })

        // No recurring window can be evaluated before the year 1.
        expect(await judge(runId, databaseAt('0000-06-01T00:00:00Z'))).toEqual(
            refused(
                runId,
                'dispatch_calendar_unreadable',
                'The calendar of the environment `staging` could not be read, so this run was not sent. Ask a project builder to check its freeze windows and business hours, then start a new run.'
            )
        )
    })
})

describe('the policy now', () => {
    const askApproval = { days: { mon: [['09:00', '17:00']] }, outside: 'require_approval' }
    const needsApproval = (runId: string) =>
        refused(
            runId,
            'dispatch_approvals_required',
            'This run now needs 1 approval and was admitted with 0, so it was not sent. Start a new run so that it can be approved.'
        )

    it.each([
        ['2030-01-07T08:59:59.999Z', true],
        ['2030-01-07T09:00:00.000Z', false],
        ['2030-01-07T17:00:00.000Z', true]
    ])('asks an approval outside business hours under require_approval: %s', async (at, asked) => {
        const runId = await queued()
        await republish({ environment: { policies: { businessHours: askApproval } } })

        expect(await judge(runId, databaseAt(at))).toEqual(asked ? needsApproval(runId) : sends)
    })

    it('counts the approval a rule now asks for', async () => {
        const runId = await queued()
        await republish({ rules: [rule('gate', 'true', { requireApproval: ['ship'] })] })

        expect(await judge(runId)).toEqual(needsApproval(runId))
    })

    it.each(['disable', 'hide'])('refuses a run of an action a rule now %ss', async (outcome) => {
        const runId = await queued()
        await republish({ rules: [rule('gate', 'true', { [outcome]: ['ship'] })] })

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_rule_blocked',
                'A project rule now blocks the action `ship` (rule `gate`), so this run was not sent. Start a new run once the rule no longer matches, or ask a project builder to review it.'
            )
        )
    })

    it('judges rules at the database’s time', async () => {
        const runId = await queued()
        const after = 'now >= timestamp("2030-01-07T00:00:00Z")'
        await republish({ rules: [rule('later', after, { disable: ['ship'] })] })

        expect(await judge(runId, databaseAt('2030-01-06T23:59:59.999Z'))).toEqual(sends)
        expect(await judge(runId, databaseAt('2030-01-07T00:00:00Z'))).toEqual(
            refusedAs('dispatch_rule_blocked')
        )
    })

    it('refuses a run whose action is no longer offered by its visibility condition', async () => {
        const availability = {
            releaseTypes: ['web'],
            environments: ['staging'],
            visibleWhen: 'now < timestamp("2030-01-07T00:00:00Z")'
        }
        const runId = await queued({ action: { availability } })

        expect(await judge(runId, databaseAt('2030-01-06T23:59:59.999Z'))).toEqual(sends)
        expect(await judge(runId, databaseAt('2030-01-07T00:00:00Z'))).toEqual(
            refused(
                runId,
                'dispatch_action_hidden',
                'The action `ship` is no longer offered for this release, because its visibility condition is now false, so this run was not sent. Check the release, then start a new run if the action is offered again.'
            )
        )
    })
})

describe('conditions that together take more than one check may', () => {
    const availability = { releaseTypes: ['web'], environments: ['staging'], visibleWhen: COSTLY }
    const together = 'The conditions of this configuration together take too much for this release. So'

    it('keep a run of an action whose own condition there is no room for from being sent', async () => {
        const runId = await queued({ action: { availability } })
        budget.units = 100

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_action_hidden',
                `${together} this run was not sent. Ask a project builder to simplify them and publish, then start a new run.`
            )
        )
    })

    it('name a rule that is broken by itself, whatever there was no room for after it', async () => {
        const gate = rule('gate', `!(${COSTLY})`, { disable: ['ship'] })
        const runId = await queued({ action: { availability }, rules: [gate] })
        const broken = rule('broken', 'release.fields.nope == "a"', { disable: ['ship'] })
        await republish({ action: { availability }, rules: [broken, gate] })
        budget.units = 1500

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_rule_blocked',
                expect.stringMatching(/could not be evaluated \(rule `broken`, EXP-\d+\), so this run/)
            )
        )
    })

    it('say so where only a rule that there is no room for asks for an approval', async () => {
        const rules = [rule('asks', `!(${COSTLY})`, { requireApproval: ['ship'] })]
        const runId = await queued({ action: { availability }, rules })
        budget.units = 1500

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_approvals_required',
                `${together} a rule that may ask for approval of the action \`ship\` could not be evaluated and this run was not sent. Ask a project builder to simplify them and publish, then start a new run.`
            )
        )
    })

    it('keep a run from being sent where a rule of its action finds no room after that', async () => {
        const rules = [rule('gate', `!(${COSTLY})`, { disable: ['ship'] })]
        const runId = await queued({ action: { availability }, rules })
        expect(await judge(runId)).toEqual(sends)
        budget.units = 1500

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_rule_blocked',
                `${together} a rule for the action \`ship\` could not be evaluated and this run was not sent. Ask a project builder to simplify them and publish, then start a new run.`
            )
        )
    })
})

describe('a condition that cannot be evaluated', () => {
    // The tag of the release is `v1.0.0`, which is no number.
    const broken = 'int(release.tag) > 0'

    it.each(['disable', 'hide'])('is named as the reason a rule %ss the action', async (outcome) => {
        const runId = await queued()
        await republish({ rules: [rule('broken', broken, { [outcome]: ['ship'] })] })

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_rule_blocked',
                'A project rule for the action `ship` could not be evaluated (rule `broken`, EXP-200), so this run was not sent. Ask a project builder to fix the rule and publish, then start a new run.'
            )
        )
    })

    it('is left out of the reason when another rule did match', async () => {
        const runId = await queued()
        const rules = [
            rule('broken', broken, { disable: ['ship'] }),
            rule('gate', 'true', { disable: ['ship'] })
        ]
        await republish({ rules })

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_rule_blocked',
                'A project rule now blocks the action `ship` (rule `gate`), so this run was not sent. Start a new run once the rule no longer matches, or ask a project builder to review it.'
            )
        )
    })

    it('is named as the reason the action is no longer offered', async () => {
        const availability = {
            releaseTypes: ['web'],
            environments: ['staging'],
            visibleWhen: `now < timestamp("2030-01-07T00:00:00Z") || ${broken}`
        }
        const runId = await queued({ action: { availability } })

        expect(await judge(runId, databaseAt('2030-01-07T00:00:00Z'))).toEqual(
            refused(
                runId,
                'dispatch_action_hidden',
                'The visibility condition of the action `ship` could not be evaluated (EXP-200), so this run was not sent. Ask a project builder to fix the condition and publish, then start a new run.'
            )
        )
    })
})

describe('a release with a value too large for its conditions to be read', () => {
    const availability = { releaseTypes: ['web'], environments: ['staging'], visibleWhen: 'true' }

    it.each<[string, Patch, string]>([
        ['the action’s own condition', { action: { availability } }, 'dispatch_action_hidden'],
        ['a rule', { rules: [rule('gate', 'false', { disable: ['ship'] })] }, 'dispatch_rule_blocked']
    ])('is laid on the release, not on %s', async (_what, patch, reason) => {
        const runId = await queued(patch)
        expect(await judge(runId)).toEqual(sends)
        const fields = JSON.stringify({ images: Array(1001).fill('x') })
        exec('UPDATE release SET fields = ? WHERE id = ?', fields, releaseId)

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                reason,
                'Something in this release is too large for the conditions to be read: `release.fields.images`. So this run was not sent. Send less in it when the release is announced. Then start a new run.'
            )
        )
    })
})

describe('the person who asked for the run', () => {
    const denied = (runId: string) =>
        refused(
            runId,
            'dispatch_requester_not_allowed',
            'The person who asked for this run may no longer run the action `ship`, so it was not sent. Ask someone who may to start a new run.'
        )
    async function queuedByMember(expiresAt: Date | null = null) {
        const member = person('member')
        await grant(member, ['deployer'], expiresAt)
        return { member, runId: await queued({}, member) }
    }

    it.each<[string, (member: string) => unknown]>([
        ['left the organization', (member) => exec('DELETE FROM auth_member WHERE user_id = ?', member)],
        ['lost the project role', (member) => grant(member, [])]
    ])('is judged again: the run is refused when they %s', async (_case, change) => {
        const { member, runId } = await queuedByMember()
        expect(await judge(runId)).toEqual(sends)
        await change(member)

        expect(await judge(runId)).toEqual(denied(runId))
    })

    it.each([
        ['may run actions but left the run list', 'approver', ['deployer', 'approver'], ['deployer']],
        ['stayed on the run list but may run none', 'viewer', ['deployer'], ['viewer']]
    ] as const)('is refused when they %s', async (_case, listed, before, after) => {
        const member = person('member')
        await grant(member, [...before])
        const guards = { run: { roles: [listed] } }
        const runId = await queued({ action: { guards } }, member)
        expect(await judge(runId)).toEqual(sends)
        await grant(member, [...after])

        expect(await judge(runId)).toEqual(denied(runId))
    })

    it('holds their role until it expires, by the database’s time', async () => {
        const expiresAt = new Date(requestTime.getTime() + 3_600_000)
        const { runId } = await queuedByMember(expiresAt)

        expect(await judge(runId, databaseAt(expiresAt.getTime() - 1))).toEqual(sends)
        expect(await judge(runId, databaseAt(expiresAt.getTime()))).toEqual(denied(runId))
    })

    it('is refused when the run was asked for by no person', async () => {
        const runId = await queued()
        exec("UPDATE run SET actor_id = 'token:ci'")

        expect(await judge(runId)).toEqual(denied(runId))
    })
})

describe('the connection of the executor', () => {
    const queuedOnGitHub = async () => {
        const id = await connection()
        return { id, runId: await queued({ action: onGitHub(id) }) }
    }
    const missing = (runId: string) =>
        refused(
            runId,
            'dispatch_connection_missing',
            'The connection of the action `ship` no longer exists, so this run was not sent. Choose a connection for the action, publish, then start a new run.'
        )
    /** A published usage keeps its connection, so it has to go first. */
    const forget = () => exec('DELETE FROM project_connection_usage')

    it('is read and bound to the claim', async () => {
        const { id, runId } = await queuedOnGitHub()

        expect(await judge(runId)).toMatchObject({
            kind: 'send',
            connection: { id, kind: 'github', rowVersion: 1 },
            claim: { evidence: { connection: { id, rowVersion: 1 } } }
        })
    })

    it('has to exist still', async () => {
        const { runId } = await queuedOnGitHub()
        forget()
        exec('DELETE FROM connection')

        expect(await judge(runId)).toEqual(missing(runId))
    })

    it('has to belong to the organization', async () => {
        const { runId } = await queuedOnGitHub()
        forget()
        exec('UPDATE connection SET org_id = ?', ids.next())

        expect(await judge(runId)).toEqual(missing(runId))
    })

    it('has to be named when the executor needs one', async () => {
        const runId = await queued({ action: onGitHub() })

        expect(await judge(runId)).toEqual(missing(runId))
    })

    it('may not be turned off', async () => {
        const { runId } = await queuedOnGitHub()
        exec("UPDATE connection SET status = 'disabled'")

        expect(await judge(runId)).toEqual(
            refused(
                runId,
                'dispatch_connection_disabled',
                'The connection `Acme GitHub` is turned off, so this run was not sent. Turn it on, then start a new run.'
            )
        )
    })

    const limit = (projects: string[] | null, protectedOnly = false) =>
        exec(
            'UPDATE connection SET project_ids = ?, protected_only = ?, row_version = row_version + 1',
            projects && JSON.stringify(projects),
            protectedOnly ? 1 : 0
        )
    const notAllowed = (runId: string) =>
        refused(
            runId,
            'dispatch_connection_not_allowed',
            'This project may not use the connection `Acme GitHub`, so this run was not sent. Ask an owner or admin of the organization to allow the project, then start a new run.'
        )
    const protectedOnly = (runId: string) =>
        refused(
            runId,
            'dispatch_connection_protected_only',
            'The connection `Acme GitHub` sends only to protected environments, and this run is not for one in the published configuration, so it was not sent. Run it in a protected environment, or ask an owner or admin of the organization to change the connection.'
        )

    it('has to allow this project, whenever that was set', async () => {
        const { runId } = await queuedOnGitHub()
        limit([ids.next()])
        expect(await judge(runId)).toEqual(notAllowed(runId))
        limit([])
        expect(await judge(runId)).toEqual(notAllowed(runId))
        limit([projectId.toUpperCase()])
        expect(await judge(runId)).toMatchObject({ kind: 'send' })
    })

    it('that sends only to protected environments is not used for another', async () => {
        const { runId } = await queuedOnGitHub()
        limit(null, true)

        expect(await judge(runId)).toEqual(protectedOnly(runId))
    })

    it('that sends only to protected environments is used for one', async () => {
        const action = { ...onGitHub(await connection()), ...needsOne }
        const runId = await approved(undefined, { action, environment: { protected: true } })
        limit(null, true)

        expect(await judge(runId)).toMatchObject({ kind: 'send' })
    })

    it('that sends only to protected environments is not used by a run of none', async () => {
        const availability = { releaseTypes: ['web'], environments: [] }
        const action = { ...onGitHub(await connection()), availability }
        const runId = await queued({ action }, requester, { environmentId: null })
        limit(null, true)

        expect(await judge(runId)).toEqual(protectedOnly(runId))
    })

    it.each(['google_chat', 'no-longer-offered'])(
        'has to run this executor kind, unlike %s',
        async (kind) => {
            const { runId } = await queuedOnGitHub()
            exec('UPDATE connection SET kind = ?', kind)

            expect(await judge(runId)).toEqual(
                refused(
                    runId,
                    'dispatch_connection_unusable',
                    'The connection `Acme GitHub` can no longer run `github.workflow_dispatch`, so this run was not sent. Choose another connection for the action, publish, then start a new run.'
                )
            )
        }
    )
})

describe('the rerun rule now', () => {
    const taken = (runId: string) =>
        expect.objectContaining({
            kind: 'refused',
            runId,
            code: 'dispatch_rerun_not_allowed',
            message:
                'The rerun policy of the action `ship` no longer allows this run: another run of this release revision and environment has succeeded or is still active. Check that run.'
        })

    it.each(['after_failure', 'never_after_success', 'always'])(
        'judges a success that was reported late, under %s',
        async (rerun) => {
            const first = await queued({ action: { rerun } })
            exec("UPDATE run SET status = 'timed_out' WHERE id = ?", first)
            const second = await answer(start())
            const runId = second.run?.id as string
            expect(await judge(runId)).toEqual(sends)
            exec("UPDATE run SET status = 'succeeded' WHERE id = ?", first)

            expect(await judge(runId)).toEqual(rerun === 'always' ? sends : taken(runId))
            expect(rows('SELECT status FROM run ORDER BY number')).toEqual([
                { status: 'succeeded' },
                { status: 'queued' }
            ])
        }
    )
})

describe('a refusal from what was replaced meanwhile', () => {
    /** The store, in which `change` lands once `read` has answered `times` times. */
    function landing(
        read: 'getRevision' | 'getRelease' | 'getConnection',
        times: number,
        change: () => unknown
    ): Partial<Store> {
        const answered = store[read] as (...args: unknown[]) => Promise<unknown>
        let calls = 0
        const replaced = async (...args: unknown[]) => {
            const found = await answered(...args)
            if (++calls === times) await change()
            return found
        }
        return { [read]: replaced }
    }
    const moved = { kind: 'retry', reason: 'changed' }
    /** A freeze that holds at `instant`. */
    const around = (instant: number) => ({
        id: 'd',
        reason: 'Audit',
        start: new Date(instant - 60_000).toISOString(),
        end: new Date(instant + 3_600_000).toISOString()
    })

    it.each<[string, object]>([
        ['removed the action', { action: { id: 'other' } }],
        [
            'removed the environment',
            {
                action: { availability: { releaseTypes: ['web'], environments: ['qa'] } },
                environment: { id: 'qa' }
            }
        ],
        ['changed the action', { action: { style: 'danger' } }],
        ['changed the environment', { environment: { policies: { approvals: { required: 1 } } } }],
        [
            'froze the environment',
            {
                environment: {
                    policies: {
                        freezeDates: [around(Date.now())]
                    }
                }
            }
        ],
        ['blocked the action by a rule', { rules: [rule('gate', 'true', { disable: ['ship'] })] }],
        ['asked for an approval', { rules: [rule('gate', 'true', { requireApproval: ['ship'] })] }]
    ])('gives no verdict when the configuration that %s was published over', async (_case, patch) => {
        const runId = await queued()
        await republish(patch)

        // The admitted revision is read first, then the published one.
        expect(
            await judge(
                runId,
                landing('getRevision', 2, () => republish())
            )
        ).toEqual(moved)
        expect(await judge(runId)).toEqual(sends)
    })

    it('gives no verdict when the release that was refused has been written since', async () => {
        const runId = await queued()
        await updateRelease({ status: 'failed' })

        const ready = () => updateRelease({ status: 'ready' })
        expect(await judge(runId, landing('getRelease', 1, ready))).toEqual(moved)
        expect(await judge(runId)).toEqual(sends)
    })
    it.each<[string, () => unknown]>([
        ['turned off', () => exec("UPDATE connection SET status = 'disabled'")],
        ['kept from this project', () => exec("UPDATE connection SET project_ids = '[]'")],
        ['for protected environments only', () => exec('UPDATE connection SET protected_only = 1')],
        ['of a kind that cannot run it', () => exec("UPDATE connection SET kind = 'google_chat'")]
    ])('gives no verdict when the connection that was %s has been written since', async (_case, spoil) => {
        const runId = await queued({ action: onGitHub(await connection()) })
        spoil()
        const restore = () =>
            exec(
                "UPDATE connection SET status = 'ok', kind = 'github', project_ids = NULL, protected_only = 0, row_version = row_version + 1"
            )

        expect(await judge(runId, landing('getConnection', 1, restore))).toEqual(moved)
        expect(await judge(runId)).toEqual(sends)
    })

    it('gives no verdict when a connection that was not found is there on a second look', async () => {
        const runId = await queued({ action: onGitHub(await connection()) })
        let looks = 0
        const getConnection: Store['getConnection'] = async (...args) =>
            ++looks === 1 ? undefined : store.getConnection(...args)

        expect(await judge(runId, { getConnection })).toEqual(moved)
    })
})
