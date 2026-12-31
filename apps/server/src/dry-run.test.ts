// SPDX-License-Identifier: Apache-2.0
// Trying an action against a release (US-024, B-06): the checks a start would make, told of the person
// asking, and the request it would send. Nothing is written or sent, and no secret is opened.

import { type Action, type Environment, parseConfig } from '@grantgate/config-model'
import { MASK } from '@grantgate/connector-sdk'
import { parseVersion, versionSortKey } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asIfSent } from './rate-limit.fixtures.ts'
import {
    appFor,
    BASE,
    clock,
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
    rows,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import {
    actionFor,
    asked,
    connect,
    deliver,
    github,
    HTTP_URL,
    queuedRun,
    received,
    SECRET,
    startProviders
} from './run-dispatch-job.fixtures.ts'
import { confirmationOf } from './run-shared.ts'
import { budget, COSTLY } from './work-budget.fixtures.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

const NO_ID = '00000000-0000-0000-0000-000000000000'

let app: ReturnType<typeof appFor>

beforeEach(async () => {
    await setUp()
    await startProviders()
    app = appFor({
        dryRun: { store, roles: store, clock, baseUrl: BASE, privateAccess: { cidrs: [], hostnames: [] } }
    })
})
afterEach(tearDown)

interface Answer {
    http: number
    code?: string
    detail?: string
    sent?: boolean
    configuration?: { config: string }
    release?: { id: string | null; tag: string; type: string; status: string }
    checks: { check: string; outcome: string; message: string }[]
    request: {
        method: string
        url: string
        headers: Record<string, string>
        body?: string
        bodyCut?: boolean
    } | null
    requestError?: string
    grantContext?: { token: string; runId: string }
    secrets: { name: string; set: boolean }[]
    notes: string[]
    result: { mode: string; timeoutMs: number }
}

async function tried(
    body: object,
    {
        by = requester as string | null,
        path = 'web/actions/ship',
        headers = {} as Record<string, string>
    } = {}
): Promise<Answer> {
    const response = await app.request(`${BASE}/api/v1/projects/${path}/dry-run`, {
        method: 'POST',
        headers: {
            origin: BASE,
            'content-type': 'application/json',
            ...(by && { cookie: `__Host-grant_session=${by}` }),
            ...headers
        },
        body: JSON.stringify(body)
    })

    return { http: response.status, ...((await response.json()) as Omit<Answer, 'http'>) }
}

const onStaging = (more: object = {}) => ({ release: { id: releaseId }, environment: 'staging', ...more })

const outcomes = (answer: Answer) =>
    Object.fromEntries(answer.checks.map(({ check, outcome }) => [check, outcome]))

const messageOf = (answer: Answer, check: string) =>
    answer.checks.find((each) => each.check === check)?.message

const everything = () =>
    JSON.stringify(
        ['run', 'run_event', 'job', 'release', 'release_event', 'config_revision', 'project'].map((table) =>
            rows(`SELECT * FROM ${table}`)
        )
    )

async function publishFor(provider: 'github' | 'http', more: object = {}) {
    const action = actionFor(provider, await connect(provider), more)

    await publish({ action: { guards: {}, ...action } })
    return action
}

/** A draft beside the published configuration, its whole document changed by `change`. */
async function draftDocument(change: (document: Record<string, unknown[]>) => void) {
    const published = await store.getPublished(projectId)
    const document = structuredClone(published?.document) as Record<string, unknown[]>

    change(document)
    await store.openDraft({
        id: ids.next(),
        orgId,
        projectId,
        baseRevisionId: published?.id ?? null,
        document,
        schemaVersion: published?.schemaVersion as number,
        authorId: 'publisher',
        now: requestTime
    })
}

/** The same, its first action changed. */
const draft = (change: (action: Record<string, unknown>) => void) =>
    draftDocument((document) => change(document.actions?.[0] as Record<string, unknown>))

describe('the request of a preview', () => {
    it('shows what a run then sends to an HTTP target, its secret masked, and sends none', async () => {
        const action = await publishFor('http')
        const before = everything()
        const shown = await tried(onStaging())

        expect(shown).toMatchObject({
            http: 200,
            sent: false,
            configuration: { config: 'published' },
            release: { id: releaseId, tag: 'v1.2.0', type: 'web', status: 'ready' },
            request: {
                method: 'POST',
                url: `${HTTP_URL}/deploy`,
                headers: { authorization: `Bearer ${MASK}`, 'idempotency-key': NO_ID },
                body: '{"tag":"v1.2.0"}'
            },
            grantContext: { token: MASK, runId: NO_ID },
            secrets: [{ name: 'API_TOKEN', set: false }]
        })
        expect(shown.notes).toContain(
            'The run’s id, number and link are stand-ins: a run has its own once it is started.'
        )
        expect(received).toEqual([])
        expect(everything()).toBe(before)
        expect(JSON.stringify(shown)).not.toContain(SECRET)

        await queuedRun(action)
        await deliver()
        const [real] = received

        expect(real?.url).toBe(shown.request?.url)
        expect(real?.method).toBe(shown.request?.method)
        expect(await real?.text()).toBe(shown.request?.body)
        expect([...(real?.headers.keys() ?? [])].sort()).toEqual(
            Object.keys(shown.request?.headers ?? {}).sort()
        )
    })

    it('shows and sends where the release has been deployed', async () => {
        const mapping = { staged: '{{ release.deployments.staging.status }}' }
        const action = await publishFor('http', { mapping, rerun: 'always' })
        const first = await queuedRun(action)
        exec(
            "UPDATE run SET status = 'succeeded', callback_token_hash = 'h', finished_at = ? WHERE id = ?",
            '2026-01-05T09:30:00.000Z',
            first
        )

        expect((await tried(onStaging())).request?.body).toBe('{"staged":"succeeded"}')

        await queuedRun(action)
        // The job of the ended run comes first, and sends nothing.
        await deliver()
        await deliver()

        expect(await received[0]?.text()).toBe('{"staged":"succeeded"}')
    })

    it('shows a GitHub workflow dispatch, and asks GitHub nothing', async () => {
        await publishFor('github')
        const shown = await tried(onStaging())

        expect(shown.request).toMatchObject({
            method: 'POST',
            url: `${github.url}/repos/acme/app/actions/workflows/deploy.yml/dispatches`,
            headers: { authorization: `Bearer ${MASK}` }
        })
        expect(JSON.parse(shown.request?.body ?? '')).toMatchObject({
            ref: 'main',
            inputs: { tag: 'v1.2.0' }
        })
        expect(shown.result.mode).toBe('provider_status')
        expect(asked).toEqual([])
        expect(github.counts).toMatchObject({ installation: 0, token: 0, dispatch: 0 })
    })

    it('is made from the draft where there is one, and from what is published when asked', async () => {
        await publishFor('http')
        await draft((action) => {
            ;(action.executor as { config: { path: string } }).config.path = '/next'
        })

        expect((await tried(onStaging())).request?.url).toBe(`${HTTP_URL}/next`)
        expect((await tried(onStaging({ config: 'published' }))).request?.url).toBe(`${HTTP_URL}/deploy`)
    })
})

describe('the checks of a preview', () => {
    it('says what a start would ask or refuse, and still shows the request', async () => {
        await publishFor('http')
        const builder = person('member')
        await grant(builder, ['builder'])
        await draft((action) => {
            action.guards = { confirm: 'typed', stepUp: true, approvals: { required: 1 } }
        })
        const shown = await tried(onStaging(), { by: builder })

        expect(outcomes(shown)).toMatchObject({
            availability: 'passes',
            rules: 'passes',
            calendar: 'passes',
            run_list: 'blocks',
            confirmation: 'asks',
            reason: 'asks',
            step_up: 'asks',
            inputs: 'passes',
            approvals: 'asks',
            lock: 'passes',
            rerun: 'passes'
        })
        expect(messageOf(shown, 'confirmation')).toBe('Type Staging to confirm.')
        // A typed confirmation asks for a reason too, and one long enough is taken.
        const reasoned = await tried(onStaging({ reason: 'Checked in staging' }), { by: builder })

        expect(outcomes(reasoned).reason).toBe('passes')
        // The count alone: no name or address of who could approve.
        expect(messageOf(shown, 'approvals')).toBe('One approval is needed; 2 people could give it now.')
        expect(JSON.stringify(shown)).not.toContain('@acme.test')
        expect(shown.request).not.toBeNull()
    })

    // What is to be typed, or only confirmed, and whether a reason comes with it.
    it.each<[string, Record<string, unknown>, { protected?: boolean; style?: string; warned?: boolean }]>([
        ['nothing asks', {}, {}],
        ['the action asks for a dialog', { confirm: 'dialog' }, {}],
        ['the action asks for typing', { confirm: 'typed' }, {}],
        ['the action asks for a reason', { reasonRequired: true }, {}],
        ['the environment is protected', {}, { protected: true }],
        ['“none” meets a protected environment', { confirm: 'none' }, { protected: true }],
        ['a danger button meets a protected environment', {}, { protected: true, style: 'danger' }],
        ['a danger button meets an open one', {}, { style: 'danger' }],
        ['a rule warns', {}, { warned: true }]
    ])('says what a start would ask to confirm it where %s', async (_, guards, { style, ...place }) => {
        await publishFor('http')
        await draftDocument((document) => {
            Object.assign(document.actions?.[0] as object, { guards, ...(style && { style }) })
            Object.assign(document.environments?.[0] as object, { protected: place.protected === true })
            if (place.warned) document.rules = [rule('care', 'Care', { warn: ['ship'] }, 'true')]
        })
        const written = await store.getOpenRevision(projectId)
        const { config } = parseConfig(written?.document)
        const [action] = config?.actions ?? []
        const [staging] = config?.environments ?? []
        const visibility = place.warned ? 'warned' : 'available'
        const start = confirmationOf(action as Action, staging as Environment, { visibility }, 'v1.2.0')

        const shown = await tried(onStaging())

        expect(messageOf(shown, 'confirmation')).toBe(
            start.confirm?.kind === 'typed'
                ? `Type ${start.confirm.expected} to confirm.`
                : start.confirm
                  ? 'Confirm the action.'
                  : 'No confirmation is asked.'
        )
        expect(outcomes(shown).reason).toBe(start.reasonRequired ? 'asks' : 'passes')
    })

    it('says that a lock is held and that the rerun rule refuses', async () => {
        const action = await publishFor('http', { lock: { scope: 'release' } })
        await queuedRun(action)
        const shown = await tried(onStaging())

        expect(outcomes(shown)).toMatchObject({ lock: 'blocks', rerun: 'blocks' })
        expect(messageOf(shown, 'lock')).toContain('Run #1 (queued)')
    })

    it('says that inputs are refused, and then shows no request', async () => {
        await publishFor('http')
        const shown = await tried(onStaging({ inputs: { nope: 'x' } }))

        expect(outcomes(shown).inputs).toBe('blocks')
        expect(shown.request).toBeNull()
        expect(shown.requestError).toBe('Correct the inputs first.')
    })

    it('asks for no correction where it cannot be told whether an input is shown', async () => {
        await publishFor('http')
        await draft((action) => {
            const why = { key: 'why', label: 'Why', type: 'text', required: true }
            action.inputs = [{ ...why, visibleWhen: 'release.tag == "x"' }]
        })
        const fields = JSON.stringify({ images: Array(1001).fill('x') })
        exec('UPDATE release SET fields = ? WHERE id = ?', fields, releaseId)

        const shown = await tried(onStaging())

        expect(outcomes(shown).inputs).toBe('blocks')
        expect(shown.request).toBeNull()
        expect(shown.requestError).toBe(
            'No request is shown, as whether an input is shown cannot be told. The inputs check says why.'
        )
    })

    it('says that an action is not offered without its environment', async () => {
        await publishFor('http')

        expect(outcomes(await tried({ release: { id: releaseId } })).availability).toBe('blocks')
    })

    it('says that an archived project starts nothing', async () => {
        await publishFor('http')
        await store.setProjectArchived(orgId, projectId, true, requestTime, ids.next())

        expect(outcomes(await tried(onStaging())).project).toBe('blocks')
    })
})

describe('a sample release', () => {
    it('is judged as an announcement is, kept nowhere, and says what history cannot tell', async () => {
        await publishFor('http')
        const before = everything()
        const shown = await tried({ sample: { tag: 'v9.0.0' }, environment: 'staging' })

        expect(shown.release).toEqual({ id: null, tag: 'v9.0.0', type: 'web', status: 'ready' })
        expect(shown.request?.body).toBe('{"tag":"v9.0.0"}')
        expect(outcomes(shown)).toMatchObject({
            rerun: 'not_judged',
            supersede: 'not_judged',
            lock: 'passes'
        })
        expect(everything()).toBe(before)
    })

    it.each([
        [{ tag: 'nope' }, 'release.no_matching_type'],
        [{ tag: 'v1.0.0', type: 'other' }, 'release.unknown_type'],
        [{ tag: 'v1.0.0', commit: 'not-a-sha' }, 'release.invalid_commit']
    ])('is refused as %j would be announced', async (sample, code) => {
        await publishFor('http')

        expect(await tried({ sample, environment: 'staging' })).toMatchObject({ http: 422, code })
    })
})

describe('who may try an action, on what', () => {
    it('is for those who may configure the project', async () => {
        await publishFor('http')
        const member = person('member')

        expect(await tried(onStaging(), { by: member })).toMatchObject({ http: 403, code: 'auth.forbidden' })
        await grant(member, ['builder'])
        expect((await tried(onStaging(), { by: member })).http).toBe(200)
        expect((await tried(onStaging(), { by: null })).http).toBe(401)
        expect((await tried(onStaging(), { headers: { origin: 'https://elsewhere.test' } })).http).toBe(403)
    })

    it('finds no release, action or environment that is not this project’s', async () => {
        await publishFor('http')
        const otherProject = ids.next()
        const elsewhere = ids.next()
        const version = parseVersion('v2.0.0', { scheme: 'semver' })
        if (!version) throw new Error('test tag is not valid semver')
        await store.createProject({ id: otherProject, orgId, slug: 'api', name: 'API', now: requestTime })
        await store.createRelease(
            {
                id: elsewhere,
                orgId,
                projectId: otherProject,
                releaseTypeId: 'web',
                tag: 'v2.0.0',
                version,
                versionSort: versionSortKey(version, requestTime),
                commitSha: null,
                ref: null,
                url: null,
                status: 'ready',
                source: 'api',
                fields: {},
                revision: 1,
                configRevisionId: ids.next(),
                announcedBy: 'token:ci',
                readyAt: requestTime,
                createdAt: requestTime
            },
            { events: [], jobs: [] }
        )
        const notFound = { http: 404, code: 'not_found' }

        for (const release of [{ id: elsewhere }, { id: ids.next() }]) {
            expect(await tried(onStaging({ release }))).toMatchObject(notFound)
        }
        expect(await tried(onStaging(), { path: 'web/actions/nope' })).toMatchObject(notFound)
        expect(await tried(onStaging({ environment: 'nope' }))).toMatchObject(notFound)
        expect(await tried(onStaging(), { by: person('owner', { org: ids.next() }) })).toMatchObject(notFound)
    })

    it.each([[{}], [{ release: { id: NO_ID }, sample: { tag: 'v1' } }], [{ release: { id: 'x' } }]])(
        'refuses %j',
        async (body) => {
            await publishFor('http')

            expect(await tried(body)).toMatchObject({ http: 422, code: 'validation.failed' })
        }
    )

    it('takes 30 a minute from a person', async () => {
        await publishFor('http')

        const preview = () => tried(onStaging())

        expect((await asIfSent(29, preview)).http).toBe(200)
        expect((await preview()).http).toBe(200)
        expect(await preview()).toMatchObject({ http: 429, code: 'rate_limited' })
    })

    it('does not refuse a try of the draft for the previews of what is published', async () => {
        await publishFor('http')
        await draftDocument(() => {})
        const published = () => tried(onStaging({ config: 'published' }))

        expect((await asIfSent(29, published)).http).toBe(200)
        expect((await published()).http).toBe(200)
        expect(await published()).toMatchObject({
            http: 429,
            code: 'rate_limited',
            detail: expect.stringContaining('what is published 30 times')
        })
        expect((await tried(onStaging())).http).toBe(200)
    })

    it('counts a try of the draft with the person’s checks, and not as a preview', async () => {
        await publishFor('http')
        await draftDocument(() => {})
        const published = () => tried(onStaging({ config: 'published' }))

        const draft = () => tried(onStaging())

        expect((await asIfSent(14, draft)).http).toBe(200)
        expect((await draft()).http).toBe(200)
        expect(await draft()).toMatchObject({
            http: 429,
            code: 'rate_limited',
            detail: expect.stringContaining('15 calls a minute')
        })
        expect((await asIfSent(29, published)).http).toBe(200)
        expect((await published()).http).toBe(200)
        expect((await published()).http).toBe(429)
    })

    it('bounds all that a person asks before the body is read, refused calls too', async () => {
        await publishFor('http')

        const preview = () => tried(onStaging())

        expect((await asIfSent(30, preview)).http).toBe(200)
        // Refused from here on by the limit on previews, and counted all the same: 89, then the 90th.
        expect((await asIfSent(59, preview)).http).toBe(429)
        expect(await preview()).toMatchObject({ http: 429, detail: expect.stringContaining('30 times') })

        // Refused before what it says is looked at.
        expect(await tried({ release: 'nothing' })).toMatchObject({
            http: 429,
            detail: expect.stringContaining('90 times a minute')
        })
    })
})

vi.mock('@grantgate/core', async (original) =>
    (await import('./work-budget.fixtures.ts')).budgetedCore(original)
)

const rule = (id: string, reason: string, outcomes: object, when = 'true') => ({
    id,
    name: id,
    when,
    reason,
    // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
    then: outcomes
})

const messagesOf = (answer: Answer, check: string) =>
    answer.checks.filter((each) => each.check === check).map(({ outcome, message }) => [outcome, message])

describe('what a start would find', () => {
    it('says that the conditions together take too much, where a start would', async () => {
        await publishFor('http')
        await draftDocument((document) => {
            document.rules = [rule('gate', 'Look', { disable: ['ship'] }, `!(${COSTLY})`)]
            const action = document.actions?.[0] as { availability: { visibleWhen?: string } }
            action.availability.visibleWhen = COSTLY
        })
        const judged = async () => {
            const shown = await tried(onStaging())

            return [outcomes(shown).availability, outcomes(shown).rules, messageOf(shown, 'rules')]
        }
        const together = expect.stringContaining('together take too much')
        expect(await judged()).toEqual(['passes', 'passes', expect.any(String)])
        budget.units = 1500
        expect(await judged()).toEqual(['passes', 'blocks', together])
        budget.units = 100
        expect(await judged()).toEqual(['blocks', 'blocks', together])
    })

    it('tells a condition that cannot be evaluated from one that does not hold', async () => {
        await publishFor('http')
        await draft((action) => {
            ;(action.availability as { visibleWhen?: string }).visibleWhen =
                'release.fields.nope.startsWith("a")'
        })
        const shown = await tried(onStaging())

        expect(outcomes(shown).availability).toBe('blocks')
        expect(messageOf(shown, 'availability')).toMatch(/could not be evaluated \(EXP-\d+\)/)
    })

    it('lays a value too large to read on the release, and not on the condition', async () => {
        await publishFor('http')
        await draft((action) => {
            ;(action.availability as { visibleWhen?: string }).visibleWhen = 'true'
        })
        const fields = JSON.stringify({ images: Array(1001).fill('x') })
        exec('UPDATE release SET fields = ? WHERE id = ?', fields, releaseId)

        const shown = await tried(onStaging())

        expect(outcomes(shown).availability).toBe('blocks')
        expect(messageOf(shown, 'availability')).toBe(
            'Something in this release is too large for the conditions to be read: `release.fields.images`. So a start would be refused. Send less in it when the release is announced.'
        )
    })

    it('says what to do where a rule cannot read a value of the release', async () => {
        const action = actionFor('http', await connect('http'))

        await publish({
            action: { guards: {}, ...action },
            rules: [rule('gate', 'No.', { disable: ['ship'] })]
        })
        const fields = JSON.stringify({ images: Array(1001).fill('x') })
        exec('UPDATE release SET fields = ? WHERE id = ?', fields, releaseId)

        expect(messagesOf(await tried(onStaging()), 'rules')).toEqual([
            [
                'blocks',
                'gate: Rule could not be evaluated: gate. Something in this release is too large for the conditions to be read: `release.fields.images`. Send less in it when the release is announced. (EXP-203)'
            ]
        ])
    })

    it('does not pass a lock by an environment the draft does not have', async () => {
        await publishFor('http')
        await draft((action) => {
            action.availability = { releaseTypes: ['web'], environments: [] }
            action.lock = { scope: 'environment' }
        })
        const shown = await tried({ release: { id: releaseId } })

        expect(outcomes(shown).lock).toBe('not_judged')
    })

    it('tells each thing a rule does, and only the recommendation that is shown', async () => {
        const action = actionFor('http', await connect('http'))

        await publish({
            action: { guards: {}, ...action },
            rules: [
                rule('first', 'Look first', { warn: ['ship'], requireApproval: ['ship'] }),
                rule('second', 'Ship it', { recommend: 'ship' })
            ]
        })

        expect(messagesOf(await tried(onStaging()), 'rules')).toEqual([
            ['warns', 'first: Look first'],
            ['asks', 'first: Look first'],
            ['recommends', 'second: Ship it']
        ])
    })

    it('does not call an action recommended when an earlier rule recommends another', async () => {
        const action = actionFor('http', await connect('http'))

        await publish({
            action: { guards: {}, ...action },
            rules: [
                rule('first', 'Other first', { recommend: 'other' }),
                rule('second', 'Ship it', { recommend: 'ship' })
            ]
        })
        await draftDocument((document) => {
            const [ship] = document.actions as Record<string, unknown>[]

            document.actions?.push({ ...ship, id: 'other', label: 'Other' })
        })

        expect(messagesOf(await tried(onStaging()), 'rules')).toEqual([
            ['passes', expect.stringContaining('An earlier rule recommends another action')]
        ])
    })

    it('does not count a run whose approval is past its time as holding the lock', async () => {
        const action = actionFor('http', await connect('http'), { lock: { scope: 'release' } })

        await queuedRun(action)
        exec("UPDATE run SET status = 'awaiting_approval', expires_at = '2000-01-01T00:00:00.000Z'")

        expect(outcomes(await tried(onStaging()))).toMatchObject({ lock: 'passes', rerun: 'passes' })
    })
})

/** A connection that holds its secrets, as the settings page leaves one. */
async function holding(config: Record<string, unknown> = { baseUrl: HTTP_URL }) {
    const id = ids.next()

    await store.createConnection({
        id,
        orgId,
        kind: 'http',
        name: `Acme target ${id}`,
        config,
        connectorVersion: '0.0.0',
        createdBy: requester,
        now: requestTime,
        secrets: [
            {
                id: ids.next(),
                name: 'API_TOKEN',
                version: 1,
                ciphertext: '',
                wrappedDek: '',
                kekId: '',
                fingerprint: ''
            }
        ]
    })

    return id
}

describe('what publishing the draft would find', () => {
    it('refuses a lock by environment with no environments', async () => {
        await publishFor('http')
        await draft((action) => {
            action.availability = { releaseTypes: ['web'], environments: [] }
            action.lock = { scope: 'environment' }
        })
        const shown = await tried({ release: { id: releaseId } })

        expect(outcomes(shown).configuration).toBe('blocks')
        expect(messageOf(shown, 'configuration')).toMatch(/CFG-211/)
    })

    // As publishing does: what is published already only warns, and a new use is refused.
    it.each([
        ['passes a draft that keeps a connection the project may no longer use', false, 'passes'],
        ['refuses a draft whose action newly goes through one', true, 'blocks']
    ] as const)('%s', async (_, renamed, outcome) => {
        await publishFor('http')
        await draftDocument((document) => {
            // Another id is another action, which publishing takes for new.
            if (renamed) document.actions = [{ ...(document.actions?.[0] as object), id: 'ship-again' }]
        })
        exec("UPDATE connection SET project_ids = '[]', row_version = row_version + 1")
        const shown = await tried(onStaging(), renamed ? { path: 'web/actions/ship-again' } : {})

        if (renamed) expect(messageOf(shown, 'configuration')).toMatch(/CFG-215/)
        expect(outcomes(shown).configuration).toBe(outcome)
        // The send is refused either way.
        expect(shown.checks.some(({ outcome: each }) => each === 'blocks')).toBe(true)
    })

    it('says of a draft’s other errors that they are not about this action', async () => {
        await publishFor('http')
        await draftDocument((document) => {
            document.rules = [rule('other', 'No', { warn: ['gone'] }, 'release.nothing(')]
        })
        const shown = await tried(onStaging())

        expect(messagesOf(shown, 'configuration')).toEqual([
            ['passes', expect.stringContaining('other errors keep this draft from being published')]
        ])
    })
})

describe('a draft with more patterns than a configuration may have', () => {
    /** Adds 1,000 paths to the release types, where there is room for some 900 patterns. */
    const tooMany = (document: Record<string, unknown[]>) => {
        const [type] = document.releaseTypes as object[]

        document.releaseTypes = Array.from({ length: 20 }, (_, t) => ({
            ...type,
            id: t === 0 ? 'web' : `web-${t}`,
            matching: {
                tagPattern: { value: t === 0 ? 'v*' : `dry-${t}-*` },
                paths: Array.from({ length: 50 }, (_, p) => `dry/${t}/${p}`)
            }
        }))
    }

    it('is answered with CFG-409, and nothing of it is tried', async () => {
        await publishFor('http')
        await draftDocument(tooMany)

        for (const body of [onStaging(), { sample: { tag: 'v1.0.0' }, environment: 'staging' }]) {
            const shown = await tried(body)

            expect(shown).toMatchObject({
                http: 422,
                code: 'config.invalid',
                errors: [{ code: 'CFG-409' }]
            })
            expect(shown).not.toHaveProperty('checks')
        }
        // What is published is tried as before.
        expect((await tried(onStaging({ config: 'published' }))).http).toBe(200)
    })
})

describe('what else publishing the draft would find', () => {
    it('does not pass a draft that was written before what is published now', async () => {
        await publishFor('http')
        await draft(() => {})
        exec("UPDATE config_revision SET base_revision_id = NULL WHERE status = 'draft'")
        const shown = await tried(onStaging())

        expect(messagesOf(shown, 'configuration')).toEqual([
            ['blocks', expect.stringContaining('Another revision was published after this draft was written')]
        ])
    })

    it('blocks for an error of the release’s own type', async () => {
        await publishFor('http')
        await draftDocument((document) => {
            const [type] = document.releaseTypes as { detection: { sources: object[] } }[]

            type?.detection.sources.push({ kind: 'manual', source: 'nowhere' })
        })
        const shown = await tried(onStaging())

        expect(outcomes(shown).configuration).toBe('blocks')
        expect(messageOf(shown, 'configuration')).toContain('releaseTypes[web]')
    })

    it.each<[string, string[], string]>([
        ['its repository', ['repo'], 'blocks'],
        ['its branch', ['ref'], 'blocks'],
        ['neither', [], 'passes']
    ])('judges a source a workflow takes %s from', async (_, left, outcome) => {
        await publishFor('github')
        await draftDocument((document) => {
            document.sources = [
                { id: 'app', connection: NO_ID, kind: 'github', repo: 'acme/app', defaultBranch: 'main' }
            ]
            const [action] = document.actions as { executor: { config: Record<string, unknown> } }[]

            for (const key of left) delete action?.executor.config[key]
        })
        const shown = await tried(onStaging())

        expect(outcomes(shown).configuration).toBe(outcome)
    })
})

describe('what a send would find', () => {
    async function ready(more: object = {}, connection?: string) {
        const action = actionFor('http', connection ?? (await holding()), more)

        await publish({ action: { guards: {}, ...action } })
    }

    it('passes a connection that can be used and a request that can be built', async () => {
        await ready()
        const shown = await tried(onStaging())

        expect(outcomes(shown)).toMatchObject({
            configuration: 'passes',
            connection: 'passes',
            request: 'passes'
        })
    })

    it('names a secret the connection does not have', async () => {
        await publishFor('http')
        const shown = await tried(onStaging())

        expect(outcomes(shown)).toMatchObject({ connection: 'blocks', request: 'passes' })
        expect(messageOf(shown, 'connection')).toMatch(/has a secret API_TOKEN, so a send would fail/)
    })

    it('says that a connection turned off sends nothing, and still shows the request', async () => {
        await ready()
        exec("UPDATE connection SET status = 'disabled'")
        const shown = await tried(onStaging())

        expect(outcomes(shown).connection).toBe('blocks')
        expect(messageOf(shown, 'connection')).toMatch(/is turned off, so a run would not be sent/)
        expect(shown.request).not.toBeNull()
    })

    it('judges the connection when the inputs keep the request from being built', async () => {
        await ready()
        exec("UPDATE connection SET status = 'disabled'")
        const shown = await tried(onStaging({ inputs: { nope: 'x' } }))

        expect(outcomes(shown)).toMatchObject({ connection: 'blocks', request: 'not_judged' })
    })

    it('says once that a connection is gone', async () => {
        await ready()
        await draft((action) => {
            ;(action.executor as { connection: string }).connection = NO_ID
        })
        const shown = await tried(onStaging())

        expect(outcomes(shown)).toMatchObject({ connection: 'blocks', request: 'not_judged' })
        expect(shown.requestError).toBe(
            'The action has no connection, or it is gone. Choose one for the action.'
        )
        // And publishing the draft would be refused for it.
        expect(messageOf(shown, 'configuration')).toMatch(/CFG-200/)
    })

    it('names stand-in approvers where a run would have real ones', async () => {
        await ready({
            mapping: { by: '{{ run.approvedBy[0].name }}' },
            guards: { approvals: { required: 1 } }
        })
        const shown = await tried(onStaging())

        expect(shown.requestError).toBeUndefined()
        expect(shown.request?.body).toBe('{"by":"Approver 1"}')
        expect(shown.notes).toContain('The approvers are stand-ins, one for each approval the run needs.')
    })

    it('refuses an address that is never called, with no name looked up', async () => {
        await ready({}, await holding({ baseUrl: 'http://10.0.0.5' }))
        const shown = await tried(onStaging())

        expect(messagesOf(shown, 'connection')).toEqual([
            ['blocks', expect.stringMatching(/^Grant would not send this: /)]
        ])
    })

    it('judges what a connection holds also where no request is built', async () => {
        const refused = onStaging({ inputs: { nope: 'x' } })

        await publishFor('github')
        const lacking = await tried(refused)

        expect(messagesOf(lacking, 'connection')).toEqual([
            ['blocks', expect.stringContaining('has no secret PRIVATE_KEY')]
        ])
    })

    it('judges a connection’s address also where no request is built', async () => {
        await ready({}, await holding({ baseUrl: 'http://10.0.0.5' }))
        const shown = await tried(onStaging({ inputs: { nope: 'x' } }))

        expect(outcomes(shown)).toMatchObject({ connection: 'blocks', request: 'not_judged' })
    })

    it.each<[string, object, object, string]>([
        ['the inputs are refused', {}, { inputs: { nope: 'x' } }, 'not_judged'],
        ['a template fails', { mapping: { by: '{{ run.approvedBy[0].name }}' } }, {}, 'blocks']
    ])('does not pass a connection where %s', async (_, action, asked, request) => {
        await ready(action)
        const shown = await tried(onStaging(asked))

        expect(shown.request).toBeNull()
        expect(outcomes(shown)).toMatchObject({ connection: 'not_judged', request })
    })
})
