// SPDX-License-Identifier: Apache-2.0
// The names offered for a result text, held to what the card of a finished run reads.
import { type Action, offeredNames, RESULT_NAMES, RUN_NAMES, type RunName } from '@grantgate/config-model'
import { parseTemplate } from '@grantgate/expression'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { projectNamespace } from './release-card.ts'
import { resultNameCheck } from './result-names.ts'
import { configOf, factsOf, finished, keptChange, release } from './run-card.fixtures.ts'
import { runScope } from './run-card.ts'
import { offered as offerable } from './template-names.ts'

const config = configOf((document) => {
    document.variables = [{ key: 'REGION', value: 'eu' }]
})
const shipped = release({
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
/** A run that leaves empty only what a card never holds. */
const facts = factsOf({
    config,
    run: finished({ externalUrl: 'https://ci.example.com/runs/1' }),
    release: shipped,
    // Each environment has been deployed to, so that nothing under them is empty.
    deploymentRuns: config.environments.map(({ id }, at) => ({
        releaseId: shipped.id,
        environmentId: id,
        actionId: config.actions[0]?.id as string,
        releaseRevision: shipped.revision,
        number: at + 1,
        status: 'succeeded' as const,
        finishedAt: new Date('2026-12-01T10:00:00.000Z')
    }))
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

describe('the names a result text is warned of', () => {
    const action = config.actions[0] as Action
    const check = resultNameCheck(config)
    const found = (source: string) => {
        const { ast } = parseTemplate(source)
        if (!ast) throw new Error(`Not a template: ${source}`)

        const all = check(action, ast)
        expect(all.flatMap(untold)).toEqual([])

        return all
    }
    const said = (source: string) =>
        found(source)
            .map((each) => each.message)
            .join(' ')
    const foundFor = (config: ReturnType<typeof configOf>, source: string) => {
        const { ast } = parseTemplate(source)
        if (!ast) throw new Error(`Not a template: ${source}`)

        const all = resultNameCheck(config)(config.actions[0] as Action, ast)
        expect(all.flatMap(untold)).toEqual([])

        return all
    }
    const messageOf = (config: ReturnType<typeof configOf>, source: string) =>
        foundFor(config, source)
            .map((each) => each.message)
            .join(' ')

    it('suggests no list the card does not record, and keeps every other suggestion', () => {
        expect(offerable(RESULT_NAMES.actor.keys)).toEqual(['id', 'email', 'name', 'source'])
        expect(offerable(RUN_NAMES.actor.keys)).toEqual(['id', 'email', 'name', 'orgRole', 'source', 'roles'])
        expect(said('{{ actor.role }}')).not.toContain('`actor.roles`')
        expect(said('{{ actor.grope }}')).not.toContain('`actor.groups`')
        expect(said('{{ actor.nam }}')).toContain('Did you mean `actor.name`?')
    })

    it.each([
        ['release.changedPaths', '`[]`'],
        ['release.pullRequests', '`[]`'],
        ['actor.roles', '`[]`'],
        ['actor.groups', '`[]`']
    ])('warns of %s with or without a default, saying what the card shows', (name, shown) => {
        for (const filter of ['', " | default('none')"]) {
            const warnings = found(`{{ ${name}${filter} }}`)

            expect(warnings, name).toHaveLength(1)
            expect(warnings[0]?.message).toContain(shown)
            expect(warnings[0]?.message).not.toContain('renders empty')
            expect(warnings[0]?.message).not.toContain('always renders its default')
        }
    })

    it.each(['release.commit.message', 'actor.orgRole', 'environment.lockReason', 'run.attempt'])(
        'still takes a default for the null fact %s',
        (name) => {
            expect(found(`{{ ${name} | default('none') }}`)).toEqual([])
        }
    )

    it('takes every name offered for a result text', () => {
        const ready = configOf((document) => {
            for (const field of document.releaseTypes[0].fields) field.required = true
        })
        const each = resultNameCheck(ready)
        const names = offeredNames(ready, ready.actions[0], RESULT_NAMES)
            .filter(({ namespace }) => namespace !== 'inputs')
            .flatMap(({ names }) => names)

        for (const name of names) {
            const { ast } = parseTemplate(`{{ ${name} }}`)
            if (!ast) throw new Error(`Not a template: ${name}`)
            expect(each(ready.actions[0] as Action, ast), name).toEqual([])
        }
    })

    it.each([
        '{{ release.tga }}',
        '{{ inputs.ticket }}',
        '{{ run.attempt }}',
        '{{ actor.roles[0] }}',
        '{{ environment.lockReason }}',
        '{{ release.commit.message }}',
        '{{ project.vars.REGION.x }}',
        '{{ release.fields.missing }}',
        '{{ now.year }}'
    ])('warns, never errors, of %s', (source) => {
        const warnings = found(source)

        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toMatchObject({ code: 'CFG-717', severity: 'warning' })
    })

    it('says what may be written instead', () => {
        expect(said('{{ release.tga }}')).toContain('Did you mean `release.tag`?')
        expect(said('{{ project.vars.REGON }}')).toContain('Did you mean `project.vars.REGION`?')
        expect(said('{{ release.fields.trak }}')).toContain('Did you mean `release.fields.track`?')
        expect(said('{{ inputs.ticket }}')).toContain('holds no input')
        expect(said('{{ inputs.ticket }}')).toContain('`actor`')
        expect(said('{{ run.attempt }}')).toContain('does not hold `run.attempt`')
    })

    it('takes a default in place of a name only the card lacks, and warns still of a name there is not', () => {
        expect(found("{{ run.attempt | default('none') }}")).toEqual([])
        expect(found("{{ release.tga | default('none') }}")).toEqual([
            expect.objectContaining({
                code: 'CFG-717',
                message: expect.stringContaining('always renders its default')
            })
        ])
    })

    it('warns of a field only some release types of the action have, and of a path under a field that is no JSON', () => {
        const partial = configOf((document) => {
            document.releaseTypes[0].fields = [
                { key: 'image', label: 'Image', type: 'image_ref', required: true },
                { key: 'track', label: 'Track', type: 'text', required: true },
                { key: 'note', label: 'Note', type: 'text' }
            ]
            document.releaseTypes.push({
                id: 'api',
                name: 'API',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'api-v*' } },
                fields: [
                    { key: 'image', label: 'Image', type: 'image_ref', required: true },
                    { key: 'note', label: 'Note', type: 'text' }
                ]
            })
            document.actions[0].availability.releaseTypes = ['web', 'api']
        })
        const each = resultNameCheck(partial)
        const read = (source: string) => {
            const { ast } = parseTemplate(source)
            if (!ast) throw new Error(`Not a template: ${source}`)

            return each(partial.actions[0] as Action, ast)
        }

        expect(read('{{ release.fields.image }}')).toEqual([])
        expect(read('{{ release.fields.track }}')).toEqual([
            expect.objectContaining({
                code: 'CFG-717',
                message: expect.stringContaining('release types `api`')
            })
        ])
        expect(read('{{ release.fields.note }}')).toEqual([
            expect.objectContaining({
                code: 'CFG-717',
                message: expect.stringContaining('optional on release types `web`, `api`')
            })
        ])
        expect(read("{{ release.fields.note | default('') }}")).toEqual([])
        expect(read('{{ release.fields.image.sha }}')).toEqual([
            expect.objectContaining({
                code: 'CFG-717',
                message: expect.stringContaining('Write `release.fields.image` instead')
            })
        ])
    })

    it('warns of a bare environment for an action without one, and takes its default', () => {
        const noEnvironment = configOf((document) => {
            document.actions[0].availability.environments = []
        })

        expect(foundFor(noEnvironment, '{{ environment }}')).toEqual([
            expect.objectContaining({
                code: 'CFG-717',
                message: expect.stringContaining('has no environment')
            })
        ])
        expect(foundFor(noEnvironment, '{{ environment.name }}')).toEqual([
            expect.objectContaining({
                code: 'CFG-717',
                message: expect.stringContaining('gives no `environment.name`')
            })
        ])
        expect(foundFor(noEnvironment, "{{ environment | default('none') }}")).toEqual([])
    })

    it('warns of a required field when the action also runs on a non-ready release', () => {
        const unready = configOf((document) => {
            document.releaseTypes[0].fields = [
                { key: 'image', label: 'Image', type: 'image_ref', required: true }
            ]
            document.actions[0].availability.releaseStatuses = ['ready', 'failed']
        })

        expect(foundFor(unready, '{{ release.fields.image }}')).toEqual([
            expect.objectContaining({
                code: 'CFG-717',
                message: expect.stringContaining('Only a `ready` release is sure to have')
            })
        ])
    })

    it('leaves a namespace the result context does not allow to the context check', () => {
        expect(found('{{ event.type }}')).toEqual([])
    })

    it('warns of a field that only some release types hold JSON in', () => {
        const mixed = configOf((document) => {
            document.releaseTypes[0].fields = [
                { key: 'payload', label: 'Payload', type: 'json', required: true }
            ]
            document.releaseTypes.push({
                id: 'api',
                name: 'API',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'api-v*' } },
                fields: [{ key: 'payload', label: 'Payload', type: 'text', required: true }]
            })
            document.actions[0].availability.releaseTypes = ['web', 'api']
        })

        expect(messageOf(mixed, '{{ release.fields.payload.name }}')).toContain(
            'does not always hold JSON on release types `api`'
        )
    })

    it('takes no warning for fields when the action names no release type there is', () => {
        const noType = configOf((document) => {
            document.actions[0].availability.releaseTypes = ['missing']
        })

        expect(foundFor(noType, '{{ release.fields.image }}')).toEqual([])
    })
})
