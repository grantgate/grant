// SPDX-License-Identifier: Apache-2.0
// What each executor declares of its settings, held to what judges them: the connector's check, and the
// publish check around it. A declaration that grew apart from them would draw a form whose answers are
// refused, or would leave out a setting that only JSON can then reach.

import { SCHEMA_VERSION } from '@grantgate/config-model'
import type { ExecutorField, ExecutorManifest, ExecutorSetting, JsonValue } from '@grantgate/connector-sdk'
import { checkConfig, DEFAULT_GUARDRAILS } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import {
    CONNECTORS,
    EXECUTOR_CHECKS,
    LOCAL_EXECUTOR_MANIFESTS,
    LOCAL_EXECUTORS,
    RUNNABLE_EXECUTORS
} from './connectors.ts'

const EXECUTORS = [
    ...[...CONNECTORS.values()].flatMap((manifest) => manifest.executors ?? []),
    ...LOCAL_EXECUTOR_MANIFESTS
]

/** Keys a check reads only to say that they are not taken: no setting, so no form draws them. */
const REFUSED: Partial<Record<string, readonly string[]>> = { 'http.request': ['url', 'status'] }

type Config = Record<string, JsonValue>
/** The option a choice takes in an example, by its path, such as `auth.type`. */
type Chosen = Record<string, string>

const fieldsOf = (setting: ExecutorSetting): readonly ExecutorField[] =>
    'fields' in setting ? setting.fields : []

/** Every setting and field, by path: `auth`, `auth.type`, `links[].label`. */
const declared = (settings: readonly ExecutorSetting[]) =>
    settings.flatMap((setting) => [
        { path: setting.key, setting, beside: settings as readonly ExecutorSetting[] },
        ...fieldsOf(setting).map((field) => ({
            path: `${setting.key}${setting.type === 'list' ? '[]' : ''}.${field.key}`,
            setting: field as ExecutorSetting,
            beside: fieldsOf(setting) as readonly ExecutorSetting[]
        }))
    ])

const choiceOf = (field: ExecutorSetting, path: string, chosen: Chosen) =>
    'options' in field || field.type === 'choice'
        ? (chosen[path] ?? field.example ?? field.default ?? field.options?.[0])
        : undefined

/** A config written from the declaration alone: every setting that applies, or only the required ones. */
function written(
    settings: readonly ExecutorSetting[],
    chosen: Chosen = {},
    which: 'all' | 'required' = 'all',
    at = ''
): Config {
    const config: Config = {}

    for (const setting of settings) {
        if (which === 'required' && !setting.required) continue

        if ('when' in setting && setting.when) {
            const { key, is } = setting.when
            const choice = settings.find((each) => each.key === key) as ExecutorSetting
            if (!is.includes(String(choiceOf(choice, `${at}${key}`, chosen)))) continue
        }

        const path = `${at}${setting.key}`

        if ('fields' in setting) {
            const entry = written(setting.fields, chosen, which, `${path}.`)
            config[setting.key] = setting.type === 'list' ? [entry] : entry
        } else {
            const value = choiceOf(setting, path, chosen) ?? setting.example ?? setting.default
            config[setting.key] = structuredClone(value) as JsonValue
        }
    }

    return config
}

/** One example for each option of each choice, and one as the declaration suggests. */
const variants = (settings: readonly ExecutorSetting[]) => [
    written(settings),
    ...declared(settings).flatMap(({ path, setting }) =>
        'options' in setting
            ? (setting.options ?? []).map((option) => written(settings, { [path]: option }))
            : []
    )
]

/** Where the declared settings stand in a config: an entry of a list is its first. */
function present(settings: readonly ExecutorSetting[], config: Config) {
    return declared(settings).flatMap(({ path, setting }) => {
        const keys = path.replace('[]', '.0').split('.')
        const last = keys.pop() as string
        const holder = keys.reduce<unknown>((held, key) => (held as Config | undefined)?.[key], config)

        return holder && Object.hasOwn(holder, last) ? [{ path, setting, keys, last }] : []
    })
}

/** A copy of the config with the value at this place changed, or left out when there is none. */
function changed(
    config: Config,
    { keys, last }: { keys: string[]; last: string },
    value?: JsonValue
): Config {
    const copy = structuredClone(config)
    const holder = keys.reduce<Config>((held, key) => held[key] as Config, copy)

    if (value === undefined) delete holder[last]
    else holder[last] = value

    return copy
}

const valueAt = (config: Config, { keys, last }: { keys: string[]; last: string }) =>
    keys.reduce<Config>((held, key) => held[key] as Config, config)[last] as JsonValue

/** A text, or each text of a map, with this added to its end. */
const followed = (value: JsonValue, more: string): JsonValue =>
    typeof value === 'string'
        ? `${value}${more}`
        : Object.fromEntries(Object.entries(value as Config).map(([key, text]) => [key, `${text}${more}`]))

/** What the connector's check says is wrong, in any result mode the kind takes. */
function checked(executor: ExecutorManifest, config: unknown): string[] {
    const check = EXECUTOR_CHECKS.get(executor.kind)
    if (!check) throw new Error(`${executor.kind} has no check`)

    return executor.resultModes.flatMap((resultMode) =>
        check({ config, mappingKeys: [], resultMode })
            .filter((issue) => issue.severity === 'error')
            .map((issue) => `${issue.path}: ${issue.message}`)
    )
}

const CONNECTION = '0193f2c4-0000-7000-8000-0000000000aa'

const connectorOf = (executor: ExecutorManifest) =>
    [...CONNECTORS.values()].find((manifest) =>
        manifest.executors?.some(({ kind }) => kind === executor.kind)
    )

/** A source of the project, whose repository and branch are the ones the examples write. */
const SOURCE = {
    id: 'code',
    connection: CONNECTION,
    kind: 'github',
    repo: 'acme/web',
    defaultBranch: 'main'
}

/** What publishing says is wrong with a project of one action that has these settings. */
function published(executor: ExecutorManifest, config: Config, sources: object[] = []): string[] {
    const connector = connectorOf(executor)
    const document = {
        sources,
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
        secrets: [{ name: 'API_TOKEN' }],
        actions: [
            {
                id: 'act',
                label: 'Act',
                availability: { releaseTypes: ['web'], environments: ['staging'] },
                executor: { kind: executor.kind, ...(connector && { connection: CONNECTION }), config },
                result: { mode: executor.defaultResultMode }
            }
        ]
    }
    const connections = new Map(
        connector
            ? [
                  [
                      CONNECTION,
                      {
                          kind: connector.id,
                          capabilities: [...connector.capabilities],
                          executorKinds: [executor.kind]
                      }
                  ]
              ]
            : []
    )
    const found = checkConfig(document, {
        connections,
        guardrails: DEFAULT_GUARDRAILS,
        executorChecks: EXECUTOR_CHECKS
    })

    return found.errors.map((issue) => `${issue.code} ${issue.path}: ${issue.message}`)
}

/**
 * Every key a check reads of the config it is given, by path, and in `copied` those it read by copying what
 * holds them: a spread or a rest takes every key, so what the check goes on to read of the copy is not seen.
 */
function readBy(executor: ExecutorManifest, config: Config, read: Set<string>, copied: Set<string>) {
    // A copy asks for a key's descriptor and reads it in one step.
    let described: string | undefined
    const recording = (value: unknown, at: string): unknown => {
        if (Array.isArray(value)) return value.map((each) => recording(each, `${at}[]`))
        if (typeof value !== 'object' || value === null) return value
        const path = (key: string) => (at ? `${at}.${key}` : key)

        return new Proxy(value, {
            getOwnPropertyDescriptor(target, key) {
                described = typeof key === 'string' ? path(key) : undefined

                return Reflect.getOwnPropertyDescriptor(target, key)
            },
            get(target, key) {
                const held = Reflect.get(target, key)
                if (typeof key !== 'string') return held
                if (described === path(key)) copied.add(path(key))
                described = undefined
                read.add(path(key))

                return recording(held, path(key))
            }
        })
    }

    checked(executor, recording(config, ''))
}

it('has the settings of every executor this server runs', () => {
    expect(EXECUTORS.map(({ kind }) => kind).sort()).toEqual([...RUNNABLE_EXECUTORS].sort())
    expect(LOCAL_EXECUTOR_MANIFESTS.map(({ kind }) => kind)).toEqual([...LOCAL_EXECUTORS])
    for (const executor of EXECUTORS) expect(executor.settings, executor.kind).toBeDefined()
})

describe.each(EXECUTORS.map((executor) => [executor.kind, executor] as const))('%s', (kind, executor) => {
    const settings = executor.settings ?? []

    it('declares settings a form can draw', () => {
        const lookups = [...CONNECTORS.values()].find((manifest) =>
            manifest.executors?.includes(executor)
        )?.lookups

        for (const { path, setting, beside } of declared(settings)) {
            expect(
                beside.filter(({ key }) => key === setting.key),
                path
            ).toHaveLength(1)
            expect(setting.label && setting.help, path).toBeTruthy()

            if ('fields' in setting) continue

            if (setting.type === 'choice') {
                expect(setting.options?.length, path).toBeGreaterThan(1)
                if (setting.default !== undefined) expect(setting.options).toContain(setting.default)
            } else if (setting.type !== 'boolean') {
                expect(setting.example ?? setting.default, path).toBeDefined()
            }

            if (setting.when) {
                const choice = beside.find(({ key }) => key === setting.when?.key) as ExecutorField
                for (const option of setting.when.is) expect(choice.options, path).toContain(option)
            }

            if (setting.fromSource) {
                expect(connectorOf(executor)?.id, path).toBe(setting.fromSource.kind)
                const { matching } = setting.fromSource
                if (matching)
                    expect(
                        beside.map((each) => each.key),
                        path
                    ).toContain(matching)
            }

            if (setting.lookup) {
                const lookup = lookups?.find(({ resource }) => resource === setting.lookup?.resource)
                expect(lookup, path).toBeDefined()
                expect(Object.keys(setting.lookup.params ?? {}), path).toEqual(lookup?.params ?? [])
                for (const key of Object.values(setting.lookup.params ?? {})) {
                    expect(
                        beside.map((each) => each.key),
                        path
                    ).toContain(key)
                }
            }
        }
    })

    it('names a list of the target’s keys only where the connector has it, by settings it declares', () => {
        const named = executor.mapping.lookup
        if (!named) return

        const lookup = connectorOf(executor)?.lookups?.find(({ resource }) => resource === named.resource)

        expect(lookup).toBeDefined()
        expect(Object.keys(named.params ?? {})).toEqual([
            ...(lookup?.params ?? []),
            ...(lookup?.optional ?? [])
        ])
        for (const key of Object.values(named.params ?? {})) {
            expect(settings.map((each) => each.key)).toContain(key)
        }
    })

    it('says which keys Grant adds, as many as its check counts against the most it takes', () => {
        const { adds = [], maxKeys } = executor.mapping

        // What turns a key off is a setting a form can draw, on where it is left out.
        for (const { setting } of adds) {
            const declaration = settings.find(({ key }) => key === setting)
            expect(declaration, setting).toMatchObject({ type: 'boolean', default: true })
        }
        if (maxKeys === undefined) return

        const config = written(settings, {}, 'required')
        const off = { ...config, ...Object.fromEntries(adds.map(({ setting }) => [setting, false])) }
        const takes = (count: number, written_: Config) => {
            const mappingKeys = Array.from({ length: count }, (_, at) => `key_${at}`)
            const check = EXECUTOR_CHECKS.get(executor.kind)
            const issues = check?.({ config: written_, mappingKeys, resultMode: 'fire_and_forget' }) ?? []
            return !issues.some((issue) => issue.severity === 'error' && issue.path === 'mapping')
        }

        expect(takes(maxKeys - adds.length, config)).toBe(true)
        expect(takes(maxKeys - adds.length + 1, config)).toBe(false)
        expect(takes(maxKeys, off)).toBe(true)
        expect(takes(maxKeys + 1, off)).toBe(false)
    })

    it('takes a config written from the declaration', () => {
        for (const config of [...variants(settings), written(settings, {}, 'required')]) {
            expect(checked(executor, config), JSON.stringify(config)).toEqual([])
            expect(published(executor, config), JSON.stringify(config)).toEqual([])
        }
    })

    it('takes a setting left out where a source gives it, and needs a required one where none does', () => {
        // A repository of more parts than GitHub has, and a branch written as a template: neither publishes.
        const unusable = { repo: 'acme/web/more', defaultBranch: '{{ release.tag }}' }

        for (const config of variants(settings)) {
            for (const place of present(settings, config)) {
                const { fromSource, required } = place.setting as ExecutorField
                const without = changed(config, place)

                if (!fromSource) {
                    // A source gives nothing that is not declared: no setting left out is filled by one.
                    const good = published(executor, without, [SOURCE])
                    const bad = { ...SOURCE, defaultBranch: unusable.defaultBranch }
                    expect(published(executor, without, [bad]), place.path).toEqual(good)
                    if (required) expect(good, place.path).not.toEqual([])
                    continue
                }
                const { field, matching } = fromSource
                const source = { ...SOURCE, kind: fromSource.kind }
                const given = (over: object) => published(executor, without, [{ ...source, ...over }])

                expect(given({}), place.path).toEqual([])
                if (required) expect(published(executor, without), place.path).not.toEqual([])
                // What the source holds is what the action runs with.
                expect(given({ [field]: unusable[field] }), place.path).not.toEqual([])

                if (matching) {
                    const other = { [matching]: 'acme/other', [field]: unusable[field] }
                    expect(given(other), place.path).toEqual([])
                    const cased = { [matching]: 'Acme/WEB', [field]: unusable[field] }
                    expect(given(cased), place.path).not.toEqual([])
                }
            }
        }
    })

    it('refuses a config without a required setting, and takes one without any other', () => {
        for (const config of variants(settings)) {
            for (const place of present(settings, config)) {
                const found = checked(executor, changed(config, place))
                const said = `${place.path} left out of ${JSON.stringify(config)}`

                if (place.setting.required) expect(found, said).not.toEqual([])
                else expect(found, said).toEqual([])
            }
        }
    })

    it('takes each default it declares', () => {
        for (const config of variants(settings)) {
            for (const place of present(settings, config)) {
                const { default: usual } = place.setting
                if (usual === undefined) continue

                expect(published(executor, changed(config, place, usual)), place.path).toEqual([])
            }
        }
    })

    it('refuses what a choice, a number or a switch cannot be', () => {
        for (const config of variants(settings)) {
            for (const place of present(settings, config)) {
                const wrong: Partial<Record<string, JsonValue[]>> = {
                    choice: ['nonsense', '{{ release.tag }}'],
                    number: ['ten', '{{ release.tag }}'],
                    boolean: ['yes', '{{ release.tag }}']
                }

                for (const value of wrong[place.setting.type] ?? []) {
                    expect(published(executor, changed(config, place, value)), place.path).not.toEqual([])
                }
            }
        }
    })

    it('takes a template and a secret where it declares them, and no secret elsewhere', () => {
        for (const config of variants(settings)) {
            for (const place of present(settings, config)) {
                const field = place.setting
                if ('fields' in field || !['text', 'map'].includes(field.type)) continue
                const given = valueAt(config, place)
                const after = (more: string) =>
                    published(executor, changed(config, place, followed(given, more)))

                if (field.template) {
                    expect(after('{{ release.tag }}'), place.path).toEqual([])
                    if (field.secrets) expect(after('{{ secrets.API_TOKEN }}'), place.path).toEqual([])
                    else expect(after('{{ secrets.API_TOKEN }}'), place.path).not.toEqual([])
                }

                if (field.secrets === 'required') {
                    expect(published(executor, changed(config, place, 'typed-here')), place.path).not.toEqual(
                        []
                    )
                }
            }
        }
    })

    // The other direction: a check that comes to read a key must find it declared.
    it('declares every setting its check reads, and no other', () => {
        const read = new Set<string>()
        const copied = new Set<string>()
        for (const config of [{}, ...variants(settings)]) readBy(executor, config, read, copied)

        const maps = declared(settings).filter(({ setting }) => setting.type === 'map')
        // What a map holds is a person's own names, not settings.
        const named = (path: string) => !maps.some((map) => path.startsWith(`${map.path}.`))
        const keys = [...read].filter(named)

        expect([...copied].filter(named), 'read from a copy, which hides what else is read').toEqual([])
        expect(keys.sort()).toEqual(
            [...declared(settings).map(({ path }) => path), ...(REFUSED[kind] ?? [])].sort()
        )
        for (const key of REFUSED[kind] ?? []) {
            expect(checked(executor, { ...written(settings), [key]: 'x' }), key).not.toEqual([])
        }
    })
})
