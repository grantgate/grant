// SPDX-License-Identifier: Apache-2.0
// The types publishing gives the names a condition reads (core condition-types.ts), held to the values a
// server gives them: every value of every namespace is compared with written values of each type, and what
// publishing says must be what the engine answers. Each comparison it says to write instead is published and
// run.

import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import {
    conditionTypeCheck,
    inputsActivation,
    projectNamespace,
    type ReleaseRecord,
    releaseEventNamespace,
    resolveFields,
    runRuleContext
} from '@grantgate/core'
import type { ProjectRow } from '@grantgate/db'
import { type ContextId, compileCel, evaluateCel } from '@grantgate/expression'
import { describe, expect, it } from 'vitest'

const NOW = new Date('2030-01-07T09:00:00Z')
const options = { static: [{ value: 'a', label: 'A' }] }
const inputs = [
    ...['text', 'textarea', 'number', 'boolean', 'datetime'].map((type) => ({ type })),
    ...['select', 'multiselect'].map((type) => ({ type, options }))
].map((input) => ({ ...input, key: `a_${input.type}`, label: input.type }))
const fields = ['text', 'url', 'number', 'enum', 'image_ref', 'datetime', 'json'].map((type) => ({
    key: `a_${type}`,
    label: type,
    type,
    ...(type === 'enum' && { options: ['a'] })
}))

const { config } = parseConfig({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web', timezone: 'Asia/Bangkok' },
    variables: [{ key: 'REGION', value: 'eu' }],
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } },
            fields
        }
    ],
    actions: [
        {
            id: 'ship',
            label: 'Ship',
            availability: { releaseTypes: ['web'], environments: ['staging'] },
            inputs,
            executor: {
                connection: '0193f2c4-0000-7000-8000-0000000000aa',
                kind: 'http.request',
                config: { path: '/go' }
            }
        }
    ],
    // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then`
    rules: [{ id: 'gate', name: 'Gate', when: 'true', then: { disable: ['ship'] }, reason: 'No.' }]
})
const [ship] = config?.actions ?? []
if (!config || !ship) throw new Error('the document of this test does not parse')

const resolved = resolveFields(
    config.releaseTypes[0]?.fields ?? [],
    {
        fields: {
            a_text: 'x',
            a_url: 'https://acme.test/x',
            a_number: '3',
            a_enum: 'a',
            a_image_ref: 'acme/web:1',
            a_datetime: '2030-01-01T00:00:00+07:00',
            a_json: { x: 1 }
        }
    },
    {}
)
// Only what the namespaces are made of.
const release = {
    id: 'r',
    releaseTypeId: 'web',
    tag: 'v1.2.0-rc.1',
    version: {
        raw: '1.2.0-rc.1+9',
        scheme: 'semver',
        major: 1,
        minor: 2,
        patch: 0,
        prerelease: ['rc', '1'],
        build: ['9']
    },
    commitSha: 'a'.repeat(40),
    ref: 'refs/heads/main',
    url: 'https://acme.test/releases/1',
    status: 'ready',
    source: 'api',
    fields: resolved.fields,
    authors: [{ name: 'Ann', login: 'ann', commits: 2 }],
    changes: [
        {
            sha: 'b'.repeat(40),
            message: 'feat: one',
            authorName: 'Ann',
            authorLogin: 'ann',
            prNumber: 4,
            prUrl: null,
            issueKeys: ['WEB-1'],
            committedAt: NOW
        }
    ],
    changesCount: 1,
    buildUrl: 'https://ci.acme.test/runs/1',
    revision: 1,
    createdAt: NOW
} as unknown as ReleaseRecord
const project = { id: 'project', name: 'Web', slug: 'web' } as ProjectRow
const rules = runRuleContext({
    deploymentRuns: [],
    release,
    config,
    project,
    environment: config.environments[0] ?? null,
    calendar: {
        frozen: true,
        freezeReason: 'Holiday',
        freezeEndsAt: null,
        withinBusinessHours: true,
        outsideHoursPolicy: null,
        validFrom: 0,
        validUntil: 1
    },
    now: NOW
})

// `action` and `actor` as admission gives them (run-start.ts).
const action = { id: ship.id, label: ship.label, style: ship.style, executorKind: ship.executor.kind }
const actor = { id: 'u', email: 'alex@acme.test', name: 'Alex', orgRole: 'member', source: 'web' }
const submitted = {
    a_text: 'T-1',
    a_textarea: 'n',
    a_number: 1,
    a_boolean: true,
    a_datetime: '2030-01-08T00:00:00Z',
    a_select: 'a',
    a_multiselect: ['a']
}
const asked = {
    ...rules,
    action,
    actor: { ...actor, roles: ['deployer'], groups: [] },
    inputs: inputsActivation(ship.inputs, submitted)
}

type Place = Parameters<ReturnType<typeof conditionTypeCheck>>[0]
const place = (context: ContextId) =>
    (context === 'action.visibleWhen' || context === 'input.visibleWhen'
        ? { context, action: ship }
        : { context, rule: config.rules[0] }) as Place

/** What each kind of condition is run with. */
const ACTIVATIONS: [ContextId, Record<string, unknown>][] = [
    ['rule.when', rules],
    ['action.visibleWhen', { ...rules, action }],
    ['input.visibleWhen', asked],
    [
        'routing.when',
        {
            event: releaseEventNamespace(release, config, 'release.ready', []),
            project: projectNamespace(project, config),
            now: NOW
        }
    ]
]

type Kind = 'text' | 'number' | 'bool' | 'time' | 'list' | 'map'

const kindOf = (value: unknown): Kind => {
    if (typeof value === 'string') return 'text'
    if (typeof value === 'number' || typeof value === 'bigint') return 'number'
    if (typeof value === 'boolean') return 'bool'
    if (value instanceof Date) return 'time'

    return Array.isArray(value) ? 'list' : 'map'
}

/** Every name with a value: the namespaces, what is under them, and the first item of a list. */
function named(value: unknown, name: string): [string, unknown][] {
    if (value === null || value === undefined) return []

    const kind = kindOf(value)
    const under =
        kind === 'list'
            ? (value as unknown[]).slice(0, 1).map((item) => [`${name}[0]`, item] as const)
            : kind === 'map'
              ? Object.entries(value as object).map(([key, item]) => [`${name}.${key}`, item] as const)
              : []

    return [[name, value], ...under.flatMap(([at, item]) => named(item, at))]
}

const WRITTEN: [Kind, string][] = [
    ['text', '"1"'],
    ['number', '1'],
    ['bool', 'true'],
    ['list', '["1"]']
]

describe('what publishing says of a comparison, and what the server answers', () => {
    it.each(ACTIVATIONS)('agree on every value of %s', (context, activation) => {
        const check = conditionTypeCheck(config)
        const wrong: string[] = []
        let [compared, instead] = [0, 0]

        /** `warned` is what the message must say; with none, nothing may be said. */
        const compare = (condition: string, warned?: RegExp, answer?: boolean | 'fails') => {
            const { program } = compileCel(condition, context)

            // The compiler refuses it, as it does of `now`, whose type it knows.
            if (!program) return
            compared++

            const messages = check(place(context), condition).map(({ message }) => message)
            const { value, error } = evaluateCel(program, activation)
            const came = error ? 'fails' : value

            if (warned ? !warned.test(messages.join()) : messages.length > 0) {
                wrong.push(`${condition}: publishing says ${messages.join() || 'nothing'}`)
            }
            if (answer !== undefined && came !== answer) wrong.push(`${condition}: came to ${came}`)

            // What it says to write instead is warned of no more, and runs.
            const suggested = /Write `([^`]+)`/.exec(messages.join())?.[1]

            if (suggested) {
                instead++
                compare(suggested)
                const run = compileCel(suggested, context).program
                if (!run || evaluateCel(run, activation).error) wrong.push(`${suggested}: does not run`)
            }
        }

        const names = Object.entries(activation)
            .filter(([namespace]) => namespace !== 'unavailableReleaseFacts')
            .flatMap(([namespace, value]) => named(value, namespace))

        for (const [name, value] of names) {
            const kind = kindOf(value)

            // What JSON holds is the project's own: nothing is said of it, whatever it holds.
            if (name.includes('.a_json')) {
                for (const [, written] of WRITTEN) compare(`${name} == ${written}`)
                continue
            }
            for (const [other, written] of WRITTEN) {
                if (other === kind) {
                    if (kind !== 'list') compare(`${name} == ${written}`)
                    continue
                }
                compare(`${name} == ${written}`, /never true/, false)
                compare(`${name} != ${written}`, /never false/, true)
                compare(`${name} > ${written}`, /always fails/, 'fails')
                compare(`${written} < ${name}`, /always fails/, 'fails')
                compare(`${name} in [${written}]`, /never true/, false)
            }
            if (kind !== 'list') continue

            const [item] = value as unknown[]

            for (const [other, written] of WRITTEN) {
                // A list with nothing in it shows no item to compare.
                if (other !== 'list' && item !== undefined) {
                    const same = other === kindOf(item)

                    compare(
                        `${written} in ${name}`,
                        same ? undefined : /never true/,
                        same ? undefined : false
                    )
                }
            }
        }

        expect(resolved.issues).toEqual([])
        expect(wrong).toEqual([])
        expect(compared).toBeGreaterThan(200)
        expect(instead).toBeGreaterThan(3)
    })
})
