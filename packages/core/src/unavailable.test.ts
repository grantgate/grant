// SPDX-License-Identifier: Apache-2.0
import {
    EXECUTOR_KINDS,
    type ExecutorKind,
    INPUT_TYPES,
    parseConfig,
    SCHEMA_VERSION
} from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS, preparePublish } from './config-check.ts'
import { validateRunInputs } from './run-inputs.ts'
import { namesTeamsOnly } from './unavailable.ts'

const RUNS: ReadonlySet<ExecutorKind> = new Set(['http.request', 'manual.checklist'])
const context = { connections: new Map(), guardrails: DEFAULT_GUARDRAILS, executorKinds: RUNS }

/** One action that a person ticks off, which needs no connection. */
function documentOf(action: Record<string, unknown> = {}) {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions: [
            {
                id: 'ship',
                label: 'Ship',
                availability: { releaseTypes: ['web'], environments: ['staging'] },
                executor: {
                    kind: 'manual.checklist',
                    config: { items: [{ id: 'tell', text: 'Tell the team' }] }
                },
                result: { mode: 'manual' },
                ...action
            }
        ]
    }
}

const input = (type: string, more: object = {}) => ({ key: 'pick', label: 'Pick', type, ...more })
const choices = { options: { static: [{ value: 'a', label: 'A' }] } }
const remote = { url: '/regions', itemsPath: 'items', valueField: 'id', labelField: 'name' }

type Issues = ReturnType<typeof checkConfig>['errors']
const unavailable = (issues: Issues) => {
    const found = issues.filter(({ code }) => code === 'CFG-506')
    // All of them are named, and told nothing their English does not say.
    expect(found.flatMap(untold)).toEqual([])

    return found
}
const at = (issues: Issues) => unavailable(issues).map(({ path }) => path)

describe('what this version cannot run (CFG-506)', () => {
    it('says nothing of an action that can be run', () => {
        const document = documentOf({ inputs: [input('select', choices)] })

        expect(checkConfig(document, context)).toMatchObject({ errors: [] })
    })

    it.each(EXECUTOR_KINDS.filter((kind) => !RUNS.has(kind)))(
        'refuses %s where the server cannot run it, and names what it can',
        (kind) => {
            const document = documentOf({ executor: { kind, config: {} }, result: {} })
            const [issue, ...rest] = unavailable(checkConfig(document, context).errors)

            expect(rest).toEqual([])
            expect(issue).toMatchObject({
                severity: 'error',
                path: 'actions[ship].executor.kind',
                message: `The executor \`${kind}\` isn’t available in this version. Choose one of these: \`http.request\`, \`manual.checklist\`.`
            })
        }
    )

    it('judges no kind where it is not told what the server runs', () => {
        const document = documentOf({ executor: { kind: 'grant.internal', config: {} }, result: {} })
        const { errors } = checkConfig(document, { connections: new Map(), guardrails: DEFAULT_GUARDRAILS })

        expect(unavailable(errors)).toEqual([])
    })

    // The two must not drift: what publishing takes is what a start takes.
    it.each(INPUT_TYPES)('refuses an input of type %s exactly when a start would', (type) => {
        const document = documentOf({ inputs: [input(type, type.endsWith('select') ? choices : {})] })
        const { config } = parseConfig(document)

        if (!config) throw new Error('The document does not parse')

        const started = validateRunInputs(
            config.actions[0]?.inputs ?? [],
            {},
            { now: new Date('2026-01-01T00:00:00Z') }
        )
        const refused = ['release', 'environment', 'user', 'secret'].includes(type)

        expect(started.ok).toBe(!refused)
        expect(at(checkConfig(document, context).errors)).toEqual(
            refused ? ['actions[ship].inputs[pick].type'] : []
        )
    })

    it('says what to use instead of an input, and keeps a secret out of a text input', () => {
        const said = (type: string) =>
            unavailable(checkConfig(documentOf({ inputs: [input(type)] }), context).errors)[0]?.message

        expect(said('user')).toBe(
            'An input of type `user` isn’t available in this version. Use one of these types: `text`, `textarea`, `number`, `boolean`, `select`, `multiselect`, `datetime`, or remove the input.'
        )
        expect(said('secret')).toContain('Do not take a secret in a text input')
        expect(said('secret')).not.toContain('Use one of these types')
    })

    it.each(['select', 'multiselect'])('refuses options loaded from a URL for %s', (type) => {
        const document = documentOf({ inputs: [input(type, { options: { remote } })] })

        expect(unavailable(checkConfig(document, context).errors)).toMatchObject([
            {
                path: 'actions[ship].inputs[pick].options.remote',
                message: expect.stringContaining('List the options in `options.static` instead.')
            }
        ])
    })

    it.each(['text', 'boolean', 'user'])('does not send the options of a %s to `options.static`', (type) => {
        const document = documentOf({ inputs: [input(type, { options: { remote } })] })
        const said = unavailable(checkConfig(document, context).errors).find(({ path }) =>
            path.endsWith('.options.remote')
        )

        expect(said?.message).toContain(
            `An input of type \`${type}\` takes no options: remove \`options\`, or make the input a \`select\` or \`multiselect\``
        )
        expect(said?.message).not.toContain('List the options in `options.static` instead.')
    })

    it.each<[string, object, string]>([
        ['an unsupported type', input('user', { visibleWhen: 'release.tag == "v1"' }), 'type'],
        [
            'options from a URL',
            input('select', { visibleWhen: 'release.tag == "v1"', options: { remote } }),
            'options.remote'
        ]
    ])('only warns of %s that a condition may hide: a run that hides it runs', (_what, asked, place) => {
        const document = documentOf({ inputs: [asked] })
        const { errors, warnings } = checkConfig(document, context)

        expect(at(errors)).toEqual([])
        expect(unavailable(warnings)).toMatchObject([
            {
                path: `actions[ship].inputs[pick].${place}`,
                severity: 'warning',
                message: expect.stringContaining('A run that shows this input is refused.')
            }
        ])

        const inputs = parseConfig(document).config?.actions[0]?.inputs ?? []
        const started = (tag: string) =>
            validateRunInputs(inputs, {}, { release: { tag }, now: new Date('2026-01-01T00:00:00Z') }).ok

        expect([started('v1'), started('v2')]).toEqual([false, true])
    })

    const teams = { groups: ['leads'] }
    const staging = { id: 'staging', name: 'Staging' }
    const production = { id: 'production', name: 'Production', protected: true }
    const asks = { approvals: { required: 1 } }
    /** One action over the environments given, or over those `of` names. */
    const approving = (
        guards: object,
        environments: object[] = [staging],
        of = environments.map((each) => (each as { id: string }).id)
    ) => ({
        ...documentOf({ guards, availability: { releaseTypes: ['web'], environments: of } }),
        environments
    })
    const environmentsList = (id: string) => `environments[${id}].policies.approvals.approvers.groups`
    const actionsList = 'actions[ship].guards.approve.groups'
    const teamsApprove = { policies: { approvals: { approvers: teams } } }

    it.each<[string, object, string]>([
        ['an action that asks for approvals', approving({ approve: teams, ...asks }), actionsList],
        ['an action in a protected environment', approving({ approve: teams }, [production]), actionsList],
        [
            'an action in an environment that asks',
            approving({ approve: teams }, [{ ...staging, policies: asks }]),
            actionsList
        ],
        [
            'an action of which one environment is protected',
            approving({ approve: teams }, [staging, production]),
            actionsList
        ],
        [
            'an action without an environment that asks',
            approving({ approve: teams, ...asks }, [staging], []),
            actionsList
        ],
        [
            'a protected environment',
            approving({}, [{ ...production, ...teamsApprove }]),
            environmentsList('production')
        ],
        [
            'an environment, for an action that asks',
            approving(asks, [{ ...staging, ...teamsApprove }]),
            environmentsList('staging')
        ]
    ])('refuses teams alone as approvers where approval is always asked: %s', (_where, document, path) => {
        const { errors, warnings } = checkConfig(document, context)

        expect(unavailable(warnings)).toEqual([])
        expect(unavailable(errors)).toMatchObject([
            { path, message: expect.stringContaining('Nobody could approve from this list') }
        ])
    })

    it.each<[string, object, string]>([
        ['an action that nothing always asks of', approving({ approve: teams }), actionsList],
        [
            'an environment that nothing always asks of',
            approving({}, [{ ...staging, ...teamsApprove }]),
            environmentsList('staging')
        ],
        [
            'an environment whose list the action’s own takes the place of',
            approving({ approve: { roles: ['approver'] } }, [{ ...production, ...teamsApprove }]),
            environmentsList('production')
        ]
    ])('only warns of teams alone as approvers of %s', (_where, document, path) => {
        const { errors, warnings } = checkConfig(document, context)

        expect(at(errors)).toEqual([])
        expect(unavailable(warnings)).toMatchObject([
            { path, message: expect.stringContaining('A run that needs an approval from this list') }
        ])
    })

    it('has a publish wait for those warnings to be acknowledged, not stop', () => {
        const prepared = preparePublish(
            documentOf({
                guards: { approve: teams },
                inputs: [input('user', { visibleWhen: 'false' })]
            }),
            undefined,
            { ...context, requireApprovalForProtectedScope: true }
        )

        expect(prepared.ok).toBe(true)
        expect(at(prepared.warnings)).toEqual([
            'actions[ship].inputs[pick].type',
            'actions[ship].guards.approve.groups'
        ])
    })

    it.each([
        ['a role', { roles: ['approver'], ...teams }],
        ['an email', { users: ['lead@acme.test'], ...teams }],
        ['nobody', {}]
    ])('takes approvers that name %s', (_name, approvers) => {
        const own = approving({}, [{ ...production, policies: { approvals: { approvers } } }])

        expect(at(checkConfig(own, context).errors)).toEqual([])
        expect(at(checkConfig(own, context).warnings)).toEqual([])
        expect(at(checkConfig(documentOf({ guards: { approve: approvers } }), context).errors)).toEqual([])
    })

    it('refuses a run list that names only teams', () => {
        const document = documentOf({ guards: { run: { groups: ['release-team'] } } })

        expect(unavailable(checkConfig(document, context).errors)).toMatchObject([
            {
                path: 'actions[ship].guards.run.groups',
                message: expect.stringContaining('add a project role or a verified email')
            }
        ])
    })

    it.each([
        ['a role', { roles: ['deployer'], groups: ['release-team'] }],
        ['an email', { users: ['dev@acme.test'], groups: ['release-team'] }],
        ['nobody', {}]
    ])('takes a run list that names %s', (_name, run) => {
        expect(at(checkConfig(documentOf({ guards: { run } }), context).errors)).toEqual([])
    })

    it('tells a list of teams alone from the others', () => {
        const of = (roles: string[], users: string[], groups: string[]) =>
            namesTeamsOnly({ roles: roles as never, users, groups })

        expect(of([], [], ['a'])).toBe(true)
        expect(of([], [], [])).toBe(false)
        expect(of(['deployer'], [], ['a'])).toBe(false)
        expect(of([], ['dev@acme.test'], ['a'])).toBe(false)
    })

    const everything = documentOf({
        executor: { kind: 'grant.internal', config: {} },
        result: {},
        inputs: [input('user'), { ...input('select', { options: { remote } }), key: 'region' }],
        guards: {
            run: { groups: ['release-team'] },
            approve: { groups: ['leads'] },
            approvals: { required: 1 }
        }
    })
    const places = [
        'actions[ship].executor.kind',
        'actions[ship].inputs[pick].type',
        'actions[ship].inputs[region].options.remote',
        'actions[ship].guards.run.groups',
        'actions[ship].guards.approve.groups'
    ]

    it('only warns when a configuration is exported or imported, for the new draft to repair', () => {
        const { errors, warnings } = checkConfig(everything, { ...context, transfer: true })

        expect(at(errors)).toEqual([])
        expect(at(warnings)).toEqual(places)
    })

    it('stops a publish', () => {
        const prepared = preparePublish(everything, undefined, {
            ...context,
            requireApprovalForProtectedScope: true
        })

        expect(prepared.ok).toBe(false)
        expect(at(prepared.ok ? [] : prepared.errors)).toEqual(places)
    })
})
