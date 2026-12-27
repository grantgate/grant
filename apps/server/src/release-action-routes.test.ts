// SPDX-License-Identifier: Apache-2.0
// GET /api/v1/releases/{releaseId}/actions on SQLite: what a person can do with a release, and that a run
// started from the answer is judged alike.

import type { ProjectRole } from '@grantgate/config-model'
import { parseVersion, versionSortKey } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import { asIfSent } from './rate-limit.fixtures.ts'
import type { releaseActionsAnswer } from './release-action-routes.docs.ts'
import { ACTION_READS_PER_MINUTE } from './release-action-routes.ts'
import {
    answer,
    appFor,
    BASE,
    clock,
    exec,
    grant,
    ids,
    orgId,
    person,
    post,
    projectId,
    publish,
    releaseId,
    requester,
    requestTime,
    rev,
    type Store,
    setUp,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'
import { budget, COSTLY } from './work-budget.fixtures.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

vi.mock('@grantgate/core', async (original) =>
    (await import('./work-budget.fixtures.ts')).budgetedCore(original)
)

type Actions = z.infer<typeof releaseActionsAnswer>
type Place = Actions['places'][number]
type Log = { error(fields: object, message: string): void }

const another = (id: string, patch: object = {}) => ({
    id,
    label: id[0]?.toUpperCase() + id.slice(1),
    availability: { releaseTypes: ['web'], environments: ['staging'] },
    executor: { kind: 'manual.checklist' },
    ...patch
})
const production = { id: 'production', name: 'Production', protected: true }
const inProduction = { availability: { releaseTypes: ['web'], environments: ['production'] } }
const nowhere = { availability: { releaseTypes: ['web'] }, lock: { scope: 'release' } }
const rule = (id: string, outcomes: object, when = 'true') => ({
    id,
    name: id,
    when,
    // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
    then: outcomes,
    reason: `Reason of ${id}`
})

beforeEach(setUp)
afterEach(tearDown)

const build = (overrides: Partial<Store> = {}, { log, at = clock }: { log?: Log; at?: typeof clock } = {}) =>
    appFor({
        releaseActions: { store: { ...store, ...overrides }, clock: at, log },
        runStart: { store, clock, ids }
    })

/** `null` for someone signed out. */
async function read(user: string | null = requester, { app = build(), release = releaseId } = {}) {
    const response = await app.request(`${BASE}/api/v1/releases/${release}/actions`, {
        headers: user ? { cookie: `__Host-grant_session=${user}` } : {}
    })
    const body = (await response.json()) as Actions & { code?: string }
    return { http: response.status, headers: response.headers, body }
}

const offers = ({ places }: Actions) => places.flatMap(({ actions }) => actions)

function offerOf(answered: Actions, actionId: string) {
    const found = offers(answered).find(({ id }) => id === actionId)
    if (!found) throw new Error(`${actionId} is not offered`)
    return found
}

/** Press the offer as a page would: with what it was shown, and no more. */
function press(user: string, shown: Actions, actionId: string, more: object = {}) {
    const place = shown.places.find(({ actions }) => actions.some(({ id }) => id === actionId)) as Place
    const offered = offerOf(shown, actionId)

    return answer(
        post(
            build(),
            user,
            '',
            {
                releaseId: shown.releaseId,
                releaseRevision: shown.releaseRevision,
                rev: shown.configRevisionId,
                actionId,
                environmentId: place.environment?.id ?? null,
                ...more
            },
            {
                'idempotency-key': ids.next(),
                ...(offered.confirm && { 'x-grant-confirm': offered.confirm.headerValue })
            }
        )
    )
}

const member = async (...roles: ProjectRole[]) => {
    const id = person('member')
    await grant(id, roles)
    return id
}

describe('what a release offers', () => {
    it('lists each action of each environment in its order, and POST takes it as shown', async () => {
        await publish({
            environment: { order: 2 },
            environments: [{ ...production, order: 1 }],
            actions: [
                another('deploy', {
                    ...inProduction,
                    style: 'danger',
                    inputs: [{ key: 'notes', label: 'Notes', type: 'text', help: 'What changed' }]
                })
            ]
        })

        const { http, headers, body } = await read()

        expect(http).toBe(200)
        expect(headers.get('cache-control')).toBe('no-store')
        // One typed in capitals is the same release.
        expect((await read(requester, { release: releaseId.toUpperCase() })).body.releaseId).toBe(releaseId)
        expect(body).toMatchObject({
            releaseId,
            releaseRevision: 1,
            configRevisionId: rev,
            incomplete: null
        })
        expect(body.places.map(({ environment }) => environment?.id)).toEqual(['production', 'staging'])
        expect(body.places[0]).toEqual({
            environment: { ...production, color: 'yellow', order: 1 },
            lastSucceeded: null,
            blocked: null,
            actions: [
                {
                    id: 'deploy',
                    label: 'Deploy',
                    style: 'danger',
                    dangerous: true,
                    recommended: false,
                    recommendReason: null,
                    warnings: [],
                    // The shape of the link view's, which the described app holds every answer to.
                    inputs: [expect.objectContaining({ key: 'notes', help: 'What changed' })],
                    // As a header can carry any name, and as POST takes it.
                    confirm: { kind: 'typed', expected: 'Production', headerValue: '"Production"' },
                    reasonRequired: true,
                    stepUp: true,
                    // A protected environment asks for one, whatever the guards say.
                    approvalsRequired: 1,
                    blocked: null
                }
            ]
        })
        expect(offerOf(body, 'ship')).toMatchObject({
            confirm: null,
            reasonRequired: false,
            stepUp: false,
            approvalsRequired: 1,
            blocked: null
        })

        expect(await press(requester, body, 'ship')).toMatchObject({
            http: 201,
            run: { status: 'awaiting_approval' }
        })
        expect(await press(requester, body, 'deploy', { reason: 'Ready for everyone.' })).toMatchObject({
            http: 201,
            run: { status: 'awaiting_approval' }
        })
    })

    it('reads an action with no environment in a place of its own, and POST takes it', async () => {
        await publish({ actions: [another('tag', nowhere)] })

        const { body } = await read()

        expect(body.places.map(({ environment }) => environment?.id ?? null)).toEqual(['staging', null])
        expect(await press(requester, body, 'tag')).toMatchObject({ http: 201 })
    })

    it('asks a warned action for its environment by name and a reason, as POST does', async () => {
        await publish({ rules: [rule('careful', { warn: ['ship'] })] })

        const { body } = await read()

        expect(offerOf(body, 'ship')).toMatchObject({
            warnings: [{ ruleId: 'careful', reason: 'Reason of careful' }],
            confirm: { kind: 'typed', expected: 'Staging', headerValue: '"Staging"' },
            reasonRequired: true,
            blocked: null
        })
        expect(await press(requester, body, 'ship', { reason: 'This is intentional.' })).toMatchObject({
            http: 201
        })
    })

    it('follows the release statuses each action takes', async () => {
        await publish({
            actions: [
                another('rollback', {
                    availability: {
                        releaseTypes: ['web'],
                        environments: ['staging'],
                        releaseStatuses: ['superseded']
                    }
                })
            ]
        })
        const ready = await read()
        exec("UPDATE release SET status = 'superseded'")

        const superseded = await read()

        expect(offers(ready.body).map(({ id }) => id)).toEqual(['ship'])
        expect(offers(superseded.body).map(({ id }) => id)).toEqual(['rollback'])
        expect(await press(requester, superseded.body, 'rollback')).toMatchObject({ http: 201 })
    })
})

describe('what a place says of its environment', () => {
    /** A release of the project that is not the one that is read. */
    async function otherRelease(tag: string) {
        const id = ids.next()
        const version = parseVersion(tag, { scheme: 'semver' })
        if (!version) throw new Error(`${tag} is not valid semver`)
        await store.createRelease(
            {
                id,
                orgId,
                projectId,
                releaseTypeId: 'web',
                tag,
                version,
                versionSort: versionSortKey(version, requestTime),
                commitSha: null,
                ref: null,
                url: null,
                status: 'ready',
                source: 'api',
                fields: {},
                revision: 1,
                configRevisionId: rev,
                announcedBy: 'token:ci',
                readyAt: requestTime,
                createdAt: requestTime
            },
            { events: [], jobs: [] }
        )
        return id
    }

    const lastOfEach = ({ places }: Actions) =>
        places.map(({ environment, lastSucceeded }) => [environment?.id ?? null, lastSucceeded])

    it('has the colour and order of the revision used, and comes in that order', async () => {
        const actions = [another('deploy', inProduction)]
        const staging = { id: 'staging', name: 'Staging', protected: false }
        const shown = async () => (await read()).body.places.map(({ environment }) => environment)

        // What the document leaves out, publishing decides by the position of each in it.
        await publish({ environments: [production], actions })
        expect(await shown()).toEqual([
            { ...staging, color: 'cyan', order: 0 },
            { ...production, color: 'yellow', order: 1 }
        ])

        await publish({
            environment: { color: 'red', order: 5 },
            environments: [{ ...production, color: 'violet', order: 2 }],
            actions
        })
        expect(await shown()).toEqual([
            { ...production, color: 'violet', order: 2 },
            { ...staging, color: 'red', order: 5 }
        ])
    })

    it('says what succeeded last there, of whatever release, read once for all environments', async () => {
        const actions = [another('deploy', inProduction), another('tag', nowhere)]
        await publish({ environments: [production], actions })
        const asked: (readonly string[])[] = []
        const app = build({
            findLastSucceeded: (scoped, project, environmentIds) => {
                asked.push(environmentIds)
                return store.findLastSucceeded(scoped, project, environmentIds)
            }
        })
        const viewer = await member('viewer')
        const runId = await waiting()
        const earlier = await otherRelease('v1.1.0')
        const finishedAt = '2026-01-05T09:30:00.000Z'
        exec(
            "UPDATE run SET status = 'succeeded', finished_at = ?, release_id = ? WHERE id = ?",
            finishedAt,
            earlier,
            runId
        )
        const run = { id: runId, number: 1, finishedAt, releaseRevision: 1 }
        const last = { run, release: { id: earlier, tag: 'v1.1.0', version: '1.1.0' } }

        // Whoever can read the project's releases and runs is told, whether or not they may run anything.
        for (const user of [requester, viewer]) {
            expect(lastOfEach((await read(user, { app })).body)).toEqual([
                ['staging', last],
                ['production', null],
                [null, null]
            ])
        }
        expect(asked).toEqual([
            ['staging', 'production'],
            ['staging', 'production']
        ])

        // Grant no longer has the release it was a run of.
        const gone = ids.next()
        exec('UPDATE run SET release_id = ?', gone)
        expect(lastOfEach((await read(requester, { app })).body)[0]).toEqual([
            'staging',
            { run, release: { id: gone, tag: null, version: null } }
        ])

        // A run with no environment is not in the place with none.
        exec('UPDATE run SET environment_id = NULL')
        expect(lastOfEach((await read(requester, { app })).body).map(([, found]) => found)).toEqual([
            null,
            null,
            null
        ])
    })

    it('lists no environment that the configuration has no more, whatever ran there', async () => {
        await publish({ environments: [production], actions: [another('deploy', inProduction)] })
        const runId = await waiting()
        exec(
            "UPDATE run SET status = 'succeeded', finished_at = ?, environment_id = 'production' WHERE id = ?",
            requestTime.toISOString(),
            runId
        )
        expect((await read()).body.places[1]?.lastSucceeded?.run.id).toBe(runId)

        await publish()

        expect(lastOfEach((await read()).body)).toEqual([['staging', null]])
    })
})

describe('why an action cannot be pressed', () => {
    it('tells a viewer only that their role cannot run it, not which run holds it', async () => {
        const run = await waiting()
        const viewer = await member('viewer')

        const { http, body } = await read(viewer)

        expect(http).toBe(200)
        expect(offerOf(body, 'ship').blocked).toMatchObject({
            code: 'auth.forbidden',
            permission: 'action.run'
        })
        expect(offerOf(body, 'ship').blocked).not.toHaveProperty('holder')
        expect(JSON.stringify(body)).not.toContain(run)
        expect(await press(viewer, body, 'ship')).toMatchObject({ http: 403, code: 'auth.forbidden' })
    })

    it('says that the run list leaves the person out', async () => {
        await publish({
            actions: [
                another('release', { guards: { run: { roles: ['project_admin'], users: [], groups: [] } } }),
                another('teams', { guards: { run: { roles: [], users: [], groups: ['platform'] } } })
            ]
        })
        const deployer = await member('deployer')

        const { body } = await read(deployer)

        expect(offerOf(body, 'ship').blocked).toBeNull()
        expect(offerOf(body, 'release').blocked).toMatchObject({ code: 'run.not_in_run_list' })
        expect(offerOf(body, 'release').blocked).not.toHaveProperty('teamsOnly')
        expect(offerOf(body, 'teams').blocked).toMatchObject({
            code: 'run.not_in_run_list',
            teamsOnly: true
        })
        expect(await press(deployer, body, 'release')).toMatchObject({
            http: 403,
            code: 'run.not_in_run_list'
        })
    })

    it('leaves no trace of a hidden action for who cannot configure the project', async () => {
        const availability = {
            releaseTypes: ['web'],
            environments: ['staging'],
            visibleWhen: 'has(release.deployments)'
        }
        await publish({
            actions: [another('purge', nowhere), another('wipe', { availability })],
            rules: [rule('secret', { hide: ['purge', 'wipe'] })]
        })

        const deployed = await read(await member('deployer'))
        const administered = await read(await member('project_admin'))
        const built = await read(await member('builder'))

        expect(deployed.body.places.map(({ environment }) => environment?.id ?? null)).toEqual(['staging'])
        expect(JSON.stringify(deployed.body)).not.toMatch(/purge|wipe|secret/i)
        expect(deployed.body.incomplete).toBeNull()
        expect(offerOf(administered.body, 'purge')).toMatchObject({
            hidden: true,
            blocked: { code: 'run.rule_blocked', reasons: [{ ruleId: 'secret', reason: 'Reason of secret' }] }
        })
        // One who builds and cannot run is told that it is hidden too.
        expect(offerOf(built.body, 'purge')).toMatchObject({
            hidden: true,
            blocked: { code: 'auth.forbidden' }
        })
    })

    it('tells only who can configure the project of an action whose condition cannot say', async () => {
        const availability = {
            releaseTypes: ['web'],
            environments: ['staging'],
            visibleWhen: 'has(release.deployments)'
        }
        await publish({ actions: [another('promote', { availability })] })

        const deployed = await read(await member('deployer'))
        const administered = await read(await member('project_admin'))
        const built = await read(await member('builder'))

        // Who builds and cannot run is told of the condition to correct, not only of their role.
        expect(offerOf(built.body, 'promote').blocked).toMatchObject({ code: 'run.unavailable' })
        expect(offerOf(built.body, 'ship').blocked).toMatchObject({ code: 'auth.forbidden' })
        expect(offers(deployed.body).map(({ id }) => id)).toEqual(['ship'])
        expect(JSON.stringify(deployed.body)).not.toMatch(/promote/i)
        expect(deployed.body.incomplete).toBe(
            'An action is not shown because its condition could not be evaluated. A project builder can correct it.'
        )
        expect(administered.body.incomplete).toBeNull()
        expect(offerOf(administered.body, 'promote').blocked).toMatchObject({
            code: 'run.unavailable',
            detail: expect.stringContaining('(EXP-200)')
        })
        expect(await press(requester, administered.body, 'promote')).toMatchObject({
            http: 409,
            code: 'run.unavailable',
            detail: offerOf(administered.body, 'promote').blocked?.detail
        })
    })

    it('lays a value too large to read on the release, to who cannot configure too', async () => {
        const availability = { releaseTypes: ['web'], environments: ['staging'], visibleWhen: 'true' }
        await publish({ actions: [another('promote', { availability })] })
        exec('UPDATE release SET fields = ?', JSON.stringify({ images: Array(1001).fill('x') }))

        const { body } = await read(await member('deployer'))

        expect(offers(body).map(({ id }) => id)).toEqual(['ship'])
        expect(body.incomplete).toBe(
            'Something in this release is too large for the conditions to be read: `release.fields.images`. An action is not shown. Send less in it when the release is announced.'
        )
    })

    it.each([
        // D-07.4: a rule that cannot be evaluated disables what it would hide, and says so to everyone.
        [
            'a hide rule that cannot be evaluated',
            rule('broken', { hide: ['ship'] }, 'has(release.deployments)'),
            'Rule could not be evaluated: broken'
        ],
        ['a rule that disables', rule('off', { disable: ['ship'], recommend: 'ship' }), 'Reason of off']
    ])('names to anyone who may run an action %s, as POST does', async (_, applied, reason) => {
        await publish({ rules: [applied] })
        const deployer = await member('deployer')

        const { body } = await read(deployer)

        const refusal = { code: 'run.rule_blocked', reasons: [{ ruleId: applied.id, reason }] }
        expect(offerOf(body, 'ship')).toMatchObject({ recommended: false, blocked: refusal })
        expect(offerOf(body, 'ship')).not.toHaveProperty('hidden')
        expect(await press(deployer, body, 'ship')).toMatchObject(refusal)
    })

    it('says until when an environment is frozen, with no credential from a reason', async () => {
        const start = new Date(clock.now().getTime() - 30_000).toISOString()
        const end = new Date(clock.now().getTime() + 3_600_000).toISOString()
        const token = `grant_ci_${'a1'.repeat(16)}`
        const reason = `Cutover, watched with ${token}`
        await publish({
            environment: { policies: { freezeDates: [{ id: 'now', reason, start, end }] } },
            actions: [another('other', { availability: { releaseTypes: ['web'], environments: ['qa'] } })],
            environments: [{ id: 'qa', name: 'QA' }],
            rules: [{ ...rule('careful', { warn: ['other'] }), reason }]
        })

        const { body } = await read()

        expect(offerOf(body, 'ship').blocked).toMatchObject({
            code: 'run.freeze_active',
            title: 'The environment is frozen',
            freezeReason: 'Cutover, watched with [REDACTED:grant-token]',
            freezeEndsAt: end
        })
        expect(offerOf(body, 'other').warnings).toEqual([
            { ruleId: 'careful', reason: 'Cutover, watched with [REDACTED:grant-token]' }
        ])
        expect(JSON.stringify(body)).not.toContain(token)
        expect(await press(requester, body, 'ship')).toMatchObject({ http: 423, code: 'run.freeze_active' })
    })

    it('names the run that holds the lock, then the one the rerun policy counts, as POST does', async () => {
        const before = await read()
        const run = await waiting()

        const locked = await read()
        // An approval overdue by the database’s clock holds nothing back, as when a run starts.
        const aYearOn = async () => new Date(Date.now() + 365 * 86_400_000)
        const overdue = await read(requester, { app: build({ databaseTime: aYearOn }) })
        expect(offerOf(overdue.body, 'ship').blocked).toBeNull()
        const refusedLocked = await press(requester, before.body, 'ship')
        exec("UPDATE run SET status = 'succeeded'")
        const rerun = await read()
        const refusedRerun = await press(requester, before.body, 'ship')

        const holder = { id: run, number: 1, status: 'awaiting_approval' }
        expect(offerOf(locked.body, 'ship').blocked).toMatchObject({ code: 'run.lock_conflict', holder })
        expect(refusedLocked).toMatchObject({ code: 'run.lock_conflict', holder })
        const blockedBy = { id: run, number: 1, status: 'succeeded' }
        expect(offerOf(rerun.body, 'ship').blocked).toMatchObject({
            code: 'run.rerun_not_allowed',
            blockedBy
        })
        expect(refusedRerun).toMatchObject({ code: 'run.rerun_not_allowed', blockedBy })
    })

    it('leaves out what a read has no room to judge, which a start of its own may take', async () => {
        const availability = { releaseTypes: ['web'], environments: ['staging', 'qa'] }
        await publish({
            action: { availability, guards: {} },
            environments: [{ id: 'qa', name: 'QA' }],
            rules: [rule('off', { disable: ['ship'] }, `!(${COSTLY}) && environment.id != ""`)]
        })
        budget.units = 1500

        const { body } = await read()

        expect(body.places.map(({ actions }) => actions.map(({ id }) => id))).toEqual([['ship'], []])
        expect(body.incomplete).toContain('Some actions are not shown')
        const unshown = { releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'qa' }
        const headers = { 'idempotency-key': ids.next() }
        expect(await answer(post(build(), requester, '', unshown, headers))).toMatchObject({ http: 201 })
    })

    it('reads the calendars by the database’s clock, as POST does', async () => {
        const window = {
            id: 'f',
            reason: 'Later',
            start: '2030-01-01T00:00:00Z',
            end: '2030-01-02T00:00:00Z'
        }
        await publish({ environment: { policies: { freezeDates: [window] } } })
        const app = build({ databaseTime: async () => new Date('2030-01-01T12:00:00Z') })

        const { body } = await read(requester, { app })

        expect(offerOf(body, 'ship').blocked).toMatchObject({ code: 'run.freeze_active' })
    })
})

describe('what is kept of a release for the next read', () => {
    /** One server, its clock in the test's hands, and how often it read a configuration to judge it. */
    const serving = () => {
        let now = clock.now()
        const judged = { times: 0, after: (ms: number) => (now = new Date(now.getTime() + ms)) }
        const getRevision: Store['getRevision'] = (id, scoped) => {
            judged.times++
            return store.getRevision(id, scoped)
        }
        return { judged, app: build({ getRevision }, { at: { now: () => now } }) }
    }

    it('judges once for those who read meanwhile, and reads who they are and what runs anew', async () => {
        const { judged, app } = serving()
        const viewer = await member('viewer')
        const stranger = person('owner', { org: ids.next() })

        const [first, second] = await Promise.all([read(requester, { app }), read(viewer, { app })])
        await waiting()
        const later = await read(requester, { app })

        expect(judged.times).toBe(1)
        expect(offerOf(first.body, 'ship').blocked).toBeNull()
        expect(offerOf(second.body, 'ship').blocked).toMatchObject({ code: 'auth.forbidden' })
        expect(offerOf(later.body, 'ship').blocked).toMatchObject({ code: 'run.lock_conflict' })
        expect(await read(stranger, { app })).toMatchObject({ http: 404 })
    })

    it('reads anew what succeeded last, so a run that has just ended shows at once', async () => {
        const { judged, app } = serving()
        const last = async () => (await read(requester, { app })).body.places[0]?.lastSucceeded
        expect(await last()).toBeNull()
        const runId = await waiting()
        expect(await last()).toBeNull()
        const finishedAt = requestTime.toISOString()
        exec("UPDATE run SET status = 'succeeded', finished_at = ? WHERE id = ?", finishedAt, runId)

        expect(await last()).toEqual({
            run: { id: runId, number: 1, finishedAt, releaseRevision: 1 },
            release: { id: releaseId, tag: 'v1.2.0', version: '1.2.0' }
        })
        expect(judged.times).toBe(1)
        // A rebuild changes the release's build, not the one the run was of.
        exec('UPDATE release SET revision = 2, row_version = row_version + 1')
        expect((await read(requester, { app })).body.releaseRevision).toBe(2)
        expect((await last())?.run.releaseRevision).toBe(1)
    })

    it('judges again after ten seconds, a write to the release or a publish', async () => {
        const { judged, app } = serving()
        const readAgain = async () => (await read(requester, { app })).body

        await readAgain()
        judged.after(9_000)
        await readAgain()
        expect(judged.times).toBe(1)
        judged.after(1_000)
        await readAgain()
        expect(judged.times).toBe(2)
        exec('UPDATE release SET row_version = row_version + 1')
        await readAgain()
        expect(judged.times).toBe(3)
        await publish({ action: { label: 'Ship it' } })
        expect(offerOf(await readAgain(), 'ship').label).toBe('Ship it')
        expect(judged.times).toBe(4)
    })

    it('keeps a judgement its ten seconds from when it is made, however long that took', async () => {
        let now = clock.now()
        let judged = 0
        const getRevision: Store['getRevision'] = (id, scoped) => {
            judged++
            now = new Date(now.getTime() + 12_000)
            return store.getRevision(id, scoped)
        }
        const app = build({ getRevision }, { at: { now: () => now } })

        await read(requester, { app })
        await read(requester, { app })

        expect(judged).toBe(1)
    })

    it('counts what is left of a calendar from before the database was asked', async () => {
        let now = clock.now()
        const later = (ms: number) => new Date(now.getTime() + ms)
        const window = { id: 'f', reason: 'Short', start: later(-60_000), end: later(6_000) }
        await publish({ environment: { policies: { freezeDates: [window] } } })
        // Five seconds pass before the database's first answer is here.
        let slow = 5_000
        const databaseTime = async () => {
            const asked = now
            now = later(slow)
            slow = 0
            return asked
        }
        const app = build({ databaseTime }, { at: { now: () => now } })

        const frozen = await read(requester, { app })
        now = later(2_000)
        const thawed = await read(requester, { app })

        expect(offerOf(frozen.body, 'ship').blocked).toMatchObject({ code: 'run.freeze_active' })
        expect(offerOf(thawed.body, 'ship').blocked).toBeNull()
    })

    it('keeps a frozen answer no longer than the freeze lasts', async () => {
        const at = (ms: number) => new Date(clock.now().getTime() + ms)
        const window = { id: 'f', reason: 'Short', start: at(-60_000), end: at(3_000) }
        await publish({ environment: { policies: { freezeDates: [window] } } })
        let now = clock.now()
        const app = build({ databaseTime: async () => now }, { at: { now: () => now } })

        const frozen = await read(requester, { app })
        now = at(3_000)
        const thawed = await read(requester, { app })

        expect(offerOf(frozen.body, 'ship').blocked).toMatchObject({ code: 'run.freeze_active' })
        expect(offerOf(thawed.body, 'ship').blocked).toBeNull()
    })
})

describe('where a publish comes in between', () => {
    /** The first reads of the project answer with these changes, `null` for none, and later ones as it is. */
    const reading = (first: (object | null)[], more: Partial<Store> = {}) => {
        let reads = 0
        return build({
            ...more,
            getProject: async (id) => {
                const project = await store.getProject(id)
                const changed = first[reads++]
                return changed === null ? undefined : project && { ...project, ...changed }
            }
        })
    }
    const pointing = (publishedRevisionId: string) => ({ publishedRevisionId })

    it('answers by the configuration published since', async () => {
        const earlier = rev
        await publish({ action: { label: 'Ship it' } })

        let times = 0
        const databaseTime = () => {
            times++
            return store.databaseTime()
        }

        const { http, body } = await read(requester, {
            app: reading([pointing(earlier)], { databaseTime })
        })

        expect(http).toBe(200)
        // The judgement by what was published since has the time read again for it.
        expect(times).toBe(2)
        expect(body.configRevisionId).toBe(rev)
        expect(offerOf(body, 'ship').label).toBe('Ship it')
    })

    it('asks for the page to be loaded again where it was published twice over', async () => {
        const first = rev
        await publish()
        const second = rev
        await publish()

        const answered = await read(requester, { app: reading([pointing(first), pointing(second)]) })

        expect(answered).toMatchObject({ http: 503, body: { code: 'run.snapshot_unavailable' } })
        expect(answered.headers.get('retry-after')).toBe('1')
    })

    it.each([
        ['gone', null],
        ['another organization’s', { orgId: 'elsewhere' }]
    ])('answers 404 where the project is %s when read again', async (_, again) => {
        const earlier = rev
        await publish()

        const answered = await read(requester, { app: reading([pointing(earlier), again]) })

        expect(answered).toMatchObject({ http: 404, body: { code: 'not_found' } })
    })

    it('calls the configuration invalid where the project still points at what is not published', async () => {
        exec("UPDATE config_revision SET status = 'superseded'")

        expect(await read()).toMatchObject({ http: 409, body: { code: 'run.invalid_config' } })
    })
})

describe('where there is nothing to read', () => {
    it('answers 401 signed out, and 404 to another organization or for no such release', async () => {
        const stranger = person('owner', { org: ids.next() })

        expect(await read(null)).toMatchObject({ http: 401 })
        expect(await read('nobody')).toMatchObject({ http: 401 })
        expect(await read(stranger)).toMatchObject({ http: 404, body: { code: 'not_found' } })
        expect(await read(requester, { release: ids.next() })).toMatchObject({
            http: 404,
            body: { code: 'not_found' }
        })
    })

    it.each([
        [
            'an archived project',
            "UPDATE project SET archived_at = '2026-01-01T00:00:00.000Z'",
            'project.archived'
        ],
        [
            'a project never published',
            'UPDATE project SET published_revision_id = NULL',
            'project.not_published'
        ],
        [
            'a published revision that was changed behind Grant’s back',
            "UPDATE config_revision SET document_hash = 'x'",
            'run.invalid_config'
        ]
    ])('refuses %s', async (_, change, code) => {
        exec(change)

        expect(await read()).toMatchObject({ http: 409, body: { code } })
    })

    it('answers 503 and logs no more than the kind of error where the store fails', async () => {
        const logged: unknown[] = []
        const app = build(
            {
                getRelease: async () => {
                    throw new TypeError('password=hunter2')
                }
            },
            { log: { error: (fields, message) => logged.push([fields, message]) } }
        )

        const { http, headers, body } = await read(requester, { app })

        expect(http).toBe(503)
        expect(headers.get('retry-after')).toBe('1')
        expect(body.code).toBe('run.snapshot_unavailable')
        expect(logged).toEqual([
            [{ errorName: 'TypeError' }, 'could not read what can be run with a release']
        ])
        expect(JSON.stringify(body)).not.toContain('hunter2')
    })

    it('limits each person’s reads in a minute', async () => {
        const app = build()
        const mine = () => read(requester, { app })
        expect((await asIfSent(ACTION_READS_PER_MINUTE - 1, mine)).http).toBe(200)
        expect((await mine()).http).toBe(200)

        const over = await read(requester, { app })

        expect(over).toMatchObject({ http: 429, body: { code: 'rate_limited' } })
        expect(over.headers.get('retry-after')).toBe('60')
        expect((await read(person('admin'), { app })).http).toBe(200)
    })
})
