// SPDX-License-Identifier: Apache-2.0
// The names to offer someone writing a template of an action: those of a catalogue of run-names.ts that hold
// something, with the project's own put in. Read of a draft, so nothing is taken to be written as it should be.

import { FORBIDDEN_KEYS, inputKey, slug, varName } from './primitives.ts'
import { deploymentNames, RUN_INPUT_NAMES, RUN_NAMES, type RunName } from './run-names.ts'

type Loose = Record<string, unknown>

const record = (value: unknown): Loose =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Loose) : {}
const records = (value: unknown) => (Array.isArray(value) ? value.map(record) : [])
/** The keys of `list` that could be published and that a template can name, each once. */
const keysOf = (list: Loose[], shape: typeof inputKey | typeof varName | typeof slug, member = 'key') => [
    ...new Set(
        list
            .map((each) => each[member])
            .filter(
                (key): key is string =>
                    shape.safeParse(key).success && !(FORBIDDEN_KEYS as readonly unknown[]).includes(key)
            )
    )
]
/** What a run holds of an input of this type; none where the draft writes no type of an input. */
const heldBy = (type: unknown) =>
    typeof type === 'string' && Object.hasOwn(RUN_INPUT_NAMES, type)
        ? RUN_INPUT_NAMES[type as keyof typeof RUN_INPUT_NAMES]
        : null

/**
 * By namespace, in the order of the catalogue; a namespace with nothing to offer is left out. The catalogue is
 * that of a run being sent, unless the text is read at another time (`RESULT_NAMES`).
 */
export function offeredNames(
    document: unknown,
    action: unknown,
    catalogue: Readonly<Record<string, RunName>> = RUN_NAMES
) {
    const config = record(document)
    const availability = record(record(action).availability)
    const named = Array.isArray(availability.releaseTypes) ? availability.releaseTypes : []
    // As publishing reads them: the release types the action is offered on, all where it names none.
    const types = records(config.releaseTypes).filter(({ id }) => !named.length || named.includes(id))
    const fields = keysOf(
        types.flatMap((type) => records(type.fields)),
        inputKey
    )
    const vars = keysOf(records(config.variables), varName)
    const places = keysOf(records(config.environments), slug, 'id')
    const written = records(record(action).inputs)
    // Of two with one key publishing reads the last.
    const byKey = new Map(written.map((input) => [input.key, input.type]))
    const inputs = keysOf(written, inputKey).map((key) => ({ key, holds: heldBy(byKey.get(key)) }))
    const environments = availability.environments
    const environmentless = !Array.isArray(environments) || environments.length === 0

    const under = (name: RunName, path: string): string[] => {
        if (name === 'value') return [path]
        if (name === 'fields') return fields.map((key) => `${path}.${key}`)
        if (name === 'vars') return vars.map((key) => `${path}.${key}`)
        if (name === 'deployments') return under(deploymentNames(places), path)
        if (name === 'inputs') {
            return inputs.flatMap(({ key, holds }) => (holds ? under(holds, `${path}.${key}`) : []))
        }
        // What is not recorded, or not known when a run is sent, and what may stand under anything.
        if (typeof name === 'string') return []
        if ('list' in name) return name.list === 'unrecorded' ? [] : [path]

        return Object.entries(name.keys).flatMap(([key, each]) => under(each, `${path}.${key}`))
    }

    return Object.entries(catalogue)
        .filter(([namespace]) => namespace !== 'environment' || !environmentless)
        .map(([namespace, name]) => ({ namespace, names: under(name, namespace) }))
        .filter(({ names }) => names.length > 0)
}
