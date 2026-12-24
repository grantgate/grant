// SPDX-License-Identifier: Apache-2.0
// Judging a queued run again before it is sent, on SQLite. Each condition is broken on its own.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    answer,
    exec,
    ids,
    orgId,
    projectId,
    publish,
    releaseId,
    requester,
    requestTime,
    rev,
    type Store,
    scope,
    setUp,
    start,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { preflightRunDispatch } from './run-dispatch-preflight.ts'

type Patch = { action?: object; environment?: object }
/** A publish of the settings the runs here are admitted under, with `patch` changed. */
const republish = ({ action, environment, ...rest }: Patch = {}) =>
    publish({
        ...rest,
        action: { guards: {}, ...action },
        // Written out in every publish, so that each resolves the same approval defaults.
        environment: { policies: {}, ...environment }
    })

/** A run queued by its requester, under `patch`. */
async function queued(patch: Patch = {}, by = requester, body: object = {}) {
    await republish(patch)
    const started = await answer(start(by, body))
    expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })
    return started.run?.id as string
}

const judge = (runId: string, override: Partial<Store> = {}) =>
    preflightRunDispatch({ store: { ...store, ...override } }, scope, runId)
const refused = (runId: string, code: string, message: string) => ({
    kind: 'refused',
    runId,
    expectedVersion: 1,
    code,
    message
})
const sends = expect.objectContaining({ kind: 'send' })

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

beforeEach(setUp)
afterEach(tearDown)

describe('a queued run that may be sent', () => {
    it('gives the admitted settings, the live release and what the claim is bound to', async () => {
        const runId = await queued()
        const admitted = rev
        // Cosmetic changes are not run settings.
        await republish({ action: { label: 'Ship it', description: 'Now with words' } })

        expect(await judge(runId)).toEqual({
            kind: 'send',
            run: expect.objectContaining({ id: runId, number: 1, version: 1 }),
            snapshot: expect.objectContaining({
                admission: expect.objectContaining({ configRevisionId: admitted, releaseRevision: 1 }),
                action: expect.objectContaining({ id: 'ship', label: 'Ship' })
            }),
            project: expect.objectContaining({ id: projectId, publishedRevisionId: rev }),
            release: expect.objectContaining({ id: releaseId, revision: 1 }),
            claim: {
                expectedVersion: 1,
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

    it('sends a run of an action without an environment', async () => {
        const availability = { releaseTypes: ['web'], environments: [] }
        const runId = await queued({ action: { availability } }, requester, { environmentId: null })

        expect(await judge(runId)).toMatchObject({
            kind: 'send',
            claim: { evidence: { environmentId: null } }
        })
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
        'getRelease'
    ] as const)('gives no verdict when %s fails, and keeps its text out of the log', async (read) => {
        const runId = await queued()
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

describe('a refusal from what was replaced meanwhile', () => {
    /** The store, in which `change` lands once `read` has answered `times` times. */
    function landing(
        read: 'getRevision' | 'getRelease',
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
        ['changed the environment', { environment: { policies: { approvals: { required: 1 } } } }]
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
})
