// SPDX-License-Identifier: Apache-2.0
// The names offered for a result text, held to what the card of a finished run reads.
import { offeredNames, RESULT_NAMES, RUN_NAMES, type RunName } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { projectNamespace } from './release-card.ts'
import { configOf, factsOf, finished, keptChange, release } from './run-card.fixtures.ts'
import { runScope } from './run-card.ts'

const config = configOf((document) => {
    document.variables = [{ key: 'REGION', value: 'eu' }]
})
/** A run that leaves empty only what a card never holds. */
const facts = factsOf({
    config,
    run: finished({ externalUrl: 'https://ci.example.com/runs/1' }),
    release: release({
        url: 'https://acme.test/notes',
        buildUrl: 'https://ci.example.com/builds/1',
        version: {
            scheme: 'semver',
            raw: '1.4.2-rc.1+7',
            major: 1,
            minor: 4,
            patch: 2,
            prerelease: ['rc', '1'],
            build: ['7']
        },
        authors: [{ name: 'Ann', login: 'ann', commits: 1 }],
        changes: [keptChange(1)],
        changesCount: 1
    })
})
const scope = runScope(facts)
const held: Record<string, unknown> = {
    ...scope,
    project: projectNamespace(facts.project, config),
    now: facts.now
}
const read = (path: string) =>
    path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown>)?.[key], held)
const empty = (value: unknown) =>
    value === null || value === undefined || (Array.isArray(value) && value.length === 0)
const offered = (catalogue: Readonly<Record<string, RunName>>) =>
    offeredNames(config, config.actions[0], catalogue)
        .filter(({ namespace }) => namespace !== 'inputs')
        .flatMap(({ names }) => names)

describe('the names offered for a result text', () => {
    const names = offered(RESULT_NAMES)

    it('each hold something on the card', () => {
        // A reason to be frozen is there only while the environment is.
        expect(names.filter((name) => name !== 'environment.freezeReason' && empty(read(name)))).toEqual([])
    })

    it('leave out, of a run being sent, only what the card holds nothing of', () => {
        const left = offered(RUN_NAMES).filter((name) => !names.includes(name))

        expect(left.filter((name) => !empty(read(name)))).toEqual([])
    })

    it.each(['run', 'actor', 'environment', 'action'] as const)('hold all the card has under %s', (space) => {
        const missing = Object.entries(scope[space] ?? {})
            .filter(([, value]) => !empty(value))
            .map(([key]) => `${space}.${key}`)
            .filter((path) => !names.some((name) => name === path || name.startsWith(`${path}.`)))

        expect(missing).toEqual([])
    })
})
