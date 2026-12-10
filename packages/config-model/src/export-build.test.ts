// SPDX-License-Identifier: Apache-2.0
// Exporting a project (03 §21, 14 §2.4): what import reads back, with a placeholder wherever a value belongs
// to this installation or these people.

import { describe, expect, it } from 'vitest'
import { minimal } from './examples.fixtures.ts'
import { bindExport, readExport } from './export.ts'
import { buildExport } from './export-build.ts'
import { cloneJson } from './json.ts'
import { parseConfig } from './parse.ts'
import type { ProjectConfig } from './schema.ts'

const GITHUB = '0193a3c4-0000-7000-8000-000000000001'
const GITHUB_OTHER = '0193a3c4-0000-7000-8000-000000000002'
const CHAT = '0193a3c4-0000-7000-8000-000000000003'
const MONITOR = '0193a3c4-0000-7000-8000-000000000004'

/** A project as it is published: real connection ids, people's emails, a variable and a secret. */
function published(change: (document: Record<string, any>) => void = () => {}): ProjectConfig {
    const document: Record<string, any> = cloneJson(minimal)

    document.sources = [{ id: 'repo', connection: GITHUB, kind: 'github', repo: 'acme/docs' }]
    document.environments = [
        {
            id: 'production',
            name: 'Production',
            health: { kind: 'connector', connection: MONITOR, application: 'docs' }
        }
    ]
    document.actions[0].executor.connection = GITHUB
    document.actions[0].guards = {
        run: { roles: ['deployer'], users: ['ann@acme.test', 'bo@acme.test'], groups: [] },
        approve: { roles: [], users: ['ann@acme.test'], groups: [] }
    }
    document.actions[0].inputs = [
        {
            key: 'region',
            label: 'Region',
            type: 'select',
            options: {
                remote: {
                    connection: GITHUB_OTHER,
                    url: '/regions',
                    itemsPath: 'items',
                    valueField: 'id',
                    labelField: 'name'
                }
            }
        }
    ]
    document.channels = [
        { id: 'releases', name: 'Releases', connection: CHAT, kind: 'google_chat', target: 'spaces/AAAA' },
        { id: 'hook', kind: 'webhook', target: 'RELEASE_HOOK_URL' }
    ]
    document.variables = [
        { key: 'REGION', value: 'ap-southeast-1' },
        { key: 'TEAM', value: 'docs' }
    ]
    document.secrets = [{ name: 'RELEASE_HOOK_URL', description: 'The URL of the release webhook' }]
    change(document)

    const { config, issues } = parseConfig(document)

    if (!config) {
        throw new Error(issues.map((issue) => `${issue.code} ${issue.path}: ${issue.message}`).join('\n'))
    }

    return config
}

const options = {
    kind: 'grant.project' as const,
    grantVersion: '0.1.0',
    exportedAt: '2026-12-10T10:00:00.000Z'
}

describe('buildExport', () => {
    it('puts a placeholder in for every connection, one per connection, and imports back as it was', () => {
        const config = published()
        const before = cloneJson(config)
        const built = buildExport(config, options)

        // The project's own document is left as it was.
        expect(config).toEqual(before)
        expect(built).toMatchObject({
            kind: 'grant.project',
            exportVersion: 1,
            grantVersion: '0.1.0',
            exportedAt: '2026-12-10T10:00:00.000Z',
            secrets: [{ name: 'RELEASE_HOOK_URL', description: 'The URL of the release webhook' }]
        })
        expect(built.placeholders).toEqual({
            CONNECTION_GITHUB: {
                type: 'connection',
                capability: 'source',
                connectorKind: 'github',
                description: 'The github connection source repo uses'
            },
            CONNECTION_GOOGLE_CHAT: {
                type: 'connection',
                capability: 'notifier',
                connectorKind: 'google_chat',
                description: 'The google_chat connection channel releases uses'
            },
            CONNECTION: {
                type: 'connection',
                description: 'The connection the health check of environment production uses'
            },
            CONNECTION_2: {
                type: 'connection',
                description: 'The connection the options of input region of action deploy uses'
            }
        })
        expect(JSON.stringify(built)).not.toContain('0193a3c4')
        // Nothing else of theirs is changed when nothing else is chosen.
        expect(JSON.stringify(built)).toContain('ann@acme.test')

        const read = readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' })
        expect(read.issues).toEqual([])

        // Bound back, it is the document it came from, its connections still to choose.
        const bound = bindExport(read, {})
        expect(bound.issues).toEqual([])
        expect(bound.unboundConnections.sort()).toEqual(Object.keys(built.placeholders).sort())
        expect(bound.document).toEqual(built.document)
    })

    it('makes the values chosen placeholders, which bind back to what they were', () => {
        const config = published()
        const built = buildExport(config, {
            ...options,
            choices: { channelTargets: true, users: true, variables: ['REGION'], repos: ['repo'] }
        })

        expect(built.placeholders).toMatchObject({
            CHANNEL_RELEASES_TARGET: {
                type: 'value',
                description: 'Where channel Releases (google_chat) posts'
            },
            RUNNER_1: { type: 'value', format: 'email', description: 'Someone who may run Deploy' },
            RUNNER_2: { type: 'value', format: 'email' },
            VAR_REGION: { type: 'value', description: 'The value of variable REGION' },
            REPO_REPO: { type: 'value', example: 'owner/name' }
        })
        // A webhook's target names a secret, the same email is one placeholder, an unchosen variable stays.
        expect(built.document.channels[1]?.target).toBe('RELEASE_HOOK_URL')
        expect(built.document.actions[0]?.guards.approve?.users).toEqual(['${RUNNER_1}'])
        expect(built.document.variables[1]).toEqual({ key: 'TEAM', value: 'docs' })
        expect(JSON.stringify(built)).not.toMatch(/acme\.test|spaces\/AAAA|ap-southeast-1|acme\/docs/)

        const read = readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' })
        expect(read.issues).toEqual([])

        const bound = bindExport(read, {
            CHANNEL_RELEASES_TARGET: 'spaces/AAAA',
            RUNNER_1: 'ann@acme.test',
            RUNNER_2: 'bo@acme.test',
            VAR_REGION: 'ap-southeast-1',
            REPO_REPO: 'acme/docs'
        })
        const expected = cloneJson(built.document) as Record<string, any>

        expected.channels[0].target = 'spaces/AAAA'
        expected.actions[0].guards.run.users = ['ann@acme.test', 'bo@acme.test']
        expected.actions[0].guards.approve.users = ['ann@acme.test']
        expected.variables[0].value = 'ap-southeast-1'
        expected.sources[0].repo = 'acme/docs'
        expect(bound.issues).toEqual([])
        expect(bound.document).toEqual(expected)
    })

    it('leaves no one’s address in a template, which needs its metadata', () => {
        const built = buildExport(published(), {
            ...options,
            kind: 'grant.template',
            metadata: {
                id: 'docs-site',
                name: 'Docs site',
                version: '1.0.0',
                description: 'Ship docs.',
                tags: []
            },
            docs: { summary: 'Docs on GitHub Pages.' }
        })

        expect(Object.keys(built.placeholders)).toEqual(
            expect.arrayContaining(['CHANNEL_RELEASES_TARGET', 'RUNNER_1', 'RUNNER_2'])
        )
        expect(JSON.stringify(built)).not.toMatch(/acme\.test|spaces\/AAAA/)
        expect(readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' }).issues).toEqual([])

        const { metadata: _metadata, ...bare } = built
        expect(readExport(JSON.parse(JSON.stringify(bare))).issues).toMatchObject([{ code: 'CFG-102' }])
    })

    it('gives each place its own name, within the 64 characters import takes', () => {
        // Two keys alike for longer than a name can be: cut to fit, they still get names of their own.
        const keys = [`${'K'.repeat(62)}_A`, `${'K'.repeat(62)}_B`]
        const built = buildExport(
            published((document) => {
                document.sources = [
                    { id: 'repo', connection: GITHUB, kind: 'github', repo: 'acme/docs' },
                    { id: 'other', connection: GITHUB_OTHER, kind: 'github', repo: 'acme/other' }
                ]
                document.channels = [{ id: 'ops', connection: CHAT, kind: 'slack', target: 'C1' }]
                document.variables = keys.map((key) => ({ key, value: 'v' }))
                document.releaseTypes[0].detection.sources = [{ kind: 'scm_tag', source: 'repo' }]
            }),
            { ...options, choices: { channelTargets: true, variables: keys } }
        )
        const names = Object.keys(built.placeholders)

        expect(names).toContain('CONNECTION_GITHUB')
        expect(names).toContain('CONNECTION_GITHUB_2')
        expect(names.every((each) => /^[A-Z][A-Z0-9_]{0,63}$/.test(each))).toBe(true)
        expect(new Set(names).size).toBe(names.length)
        expect(names).toContain('CHANNEL_OPS_TARGET')
        expect(names.filter((each) => each.startsWith('VAR_K'))).toEqual([
            `VAR_${'K'.repeat(60)}`,
            `VAR_${'K'.repeat(58)}_2`
        ])
        expect(readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' }).issues).toEqual([])
    })
})
