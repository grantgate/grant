// SPDX-License-Identifier: Apache-2.0
// Exporting a project (03 §21, 14 §2.4): what import reads back, with a placeholder wherever a value belongs
// to this installation or these people.

import { describe, expect, it } from 'vitest'
import { minimal } from './examples.fixtures.ts'
import { bindExport, readExport, valuePlaceholderProblem } from './export.ts'
import { addressesIn, buildExport } from './export-build.ts'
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
            health: { kind: 'connector', connection: MONITOR, application: 'docs' },
            policies: { approvals: { approvers: { users: ['boss@acme.test'] } } }
        }
    ]
    document.actions[0].executor.connection = GITHUB
    document.actions[0].executor.config.repo = 'acme/docs'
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
        { id: 'hook', kind: 'webhook', target: 'RELEASE_HOOK_URL' },
        // In webhook mode, Teams posts to a URL kept in a secret; email still writes to addresses.
        { id: 'teams', kind: 'teams', mode: 'webhook', connection: CHAT, target: 'TEAMS_HOOK_URL' },
        { id: 'gc', kind: 'google_chat', mode: 'webhook', connection: CHAT, target: 'GC_HOOK_URL' },
        { id: 'mail', kind: 'email', mode: 'webhook', connection: CHAT, target: 'release@acme.test' }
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
            CHANNEL_MAIL_TARGET: { type: 'value' },
            RUNNERS_DEPLOY: {
                type: 'value',
                format: 'email',
                multiple: true,
                optional: true,
                description: 'The people who may run Deploy, one email each'
            },
            APPROVERS_DEPLOY: { type: 'value', format: 'email', multiple: true, optional: true },
            ENV_APPROVERS_PRODUCTION: {
                description: 'The people who approve runs in Production, one email each'
            },
            VAR_REGION: { type: 'value', description: 'The value of variable REGION' },
            REPO_REPO: { type: 'value', example: 'owner/name' }
        })
        // A webhook's target names a secret (a Teams one's in webhook mode too), each list of people is one
        // placeholder, an unchosen variable stays.
        expect(built.document.channels.map((channel) => channel.target)).toEqual([
            '${CHANNEL_RELEASES_TARGET}',
            'RELEASE_HOOK_URL',
            'TEAMS_HOOK_URL',
            'GC_HOOK_URL',
            '${CHANNEL_MAIL_TARGET}'
        ])
        // The GitHub action dispatching to the source's repository names it by the same placeholder.
        expect(built.document.actions[0]?.executor.config).toMatchObject({ repo: '${REPO_REPO}' })
        expect(built.document.actions[0]?.guards.run.users).toEqual(['${RUNNERS_DEPLOY}'])
        expect(built.document.actions[0]?.guards.approve?.users).toEqual(['${APPROVERS_DEPLOY}'])
        expect(built.document.environments[0]?.policies.approvals.approvers?.users).toEqual([
            '${ENV_APPROVERS_PRODUCTION}'
        ])
        expect(built.document.variables[1]).toEqual({ key: 'TEAM', value: 'docs' })
        expect(JSON.stringify(built)).not.toMatch(/acme\.test|spaces\/AAAA|ap-southeast-1|acme\/docs/)

        const read = readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' })
        expect(read.issues).toEqual([])

        const bound = bindExport(read, {
            CHANNEL_RELEASES_TARGET: 'spaces/AAAA',
            CHANNEL_MAIL_TARGET: 'release@acme.test',
            RUNNERS_DEPLOY: ['ann@acme.test', 'bo@acme.test'],
            APPROVERS_DEPLOY: ['ann@acme.test'],
            ENV_APPROVERS_PRODUCTION: ['boss@acme.test'],
            VAR_REGION: 'ap-southeast-1',
            REPO_REPO: 'acme/docs'
        })
        const expected = cloneJson(built.document) as Record<string, any>

        expected.channels[0].target = 'spaces/AAAA'
        expected.channels[4].target = 'release@acme.test'
        expected.actions[0].executor.config.repo = 'acme/docs'
        expected.environments[0].policies.approvals.approvers.users = ['boss@acme.test']
        expected.actions[0].guards.run.users = ['ann@acme.test', 'bo@acme.test']
        expected.actions[0].guards.approve.users = ['ann@acme.test']
        expected.variables[0].value = 'ap-southeast-1'
        expected.sources[0].repo = 'acme/docs'
        expect(bound.issues).toEqual([])
        expect(bound.document).toEqual(expected)

        // Whoever imports names their own people, as few as they have, or none.
        const fewer = bindExport(read, {
            CHANNEL_RELEASES_TARGET: 'spaces/BBBB',
            CHANNEL_MAIL_TARGET: 'ship@beta.test',
            RUNNERS_DEPLOY: ['cy@beta.test'],
            APPROVERS_DEPLOY: null,
            ENV_APPROVERS_PRODUCTION: null,
            VAR_REGION: 'eu-west-1',
            REPO_REPO: 'beta/docs'
        })
        expect(fewer.issues).toEqual([])
        expect((fewer.document as Record<string, any>).actions[0].guards).toMatchObject({
            run: { users: ['cy@beta.test'] },
            approve: { users: [] }
        })
    })

    it('says why a value could not be filled in for a placeholder and bound back as it was', () => {
        expect(
            ['ap-southeast-1', '', 'line1\nline2', 'x'.repeat(1001), ' padded'].map(valuePlaceholderProblem)
        ).toEqual([
            null,
            'is empty',
            'spans lines or holds control characters',
            'is longer than 1000 characters',
            'has spaces around it'
        ])
    })

    it('makes one placeholder of a list however many people it has, so a big team exports too', () => {
        const team = Array.from({ length: 100 }, (_, at) => `person${at}@acme.test`)
        const built = buildExport(
            published((document) => {
                document.actions[0].guards.run.users = team
            }),
            { ...options, choices: { users: true } }
        )

        expect(Object.keys(built.placeholders).filter((each) => each.endsWith('_DEPLOY'))).toEqual([
            'RUNNERS_DEPLOY',
            'APPROVERS_DEPLOY'
        ])
        expect(readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' }).issues).toEqual([])
    })

    it('finds what looks like an address anywhere, which a template must not keep', () => {
        const built = buildExport(
            published((document) => {
                document.actions[0].mapping.requested_by = 'Sent by ops@acme.test'
            }),
            { ...options, kind: 'grant.template' }
        )

        expect(addressesIn(built.document)).toEqual([['actions', 0, 'mapping', 'requested_by']])
        expect(addressesIn({ note: '{{ actor.email }} at 10:00', at: 'a@b' })).toEqual([])
        // A git remote written the scp way is a host, not someone's address.
        expect(addressesIn({ remote: 'git@github.com:acme/shop.git' })).toEqual([])
        expect(addressesIn({ remote: 'mail git@github.com, then' })).toEqual([['remote']])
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
            expect.arrayContaining([
                'CHANNEL_RELEASES_TARGET',
                'CHANNEL_MAIL_TARGET',
                'RUNNERS_DEPLOY',
                'APPROVERS_DEPLOY',
                'ENV_APPROVERS_PRODUCTION'
            ])
        )
        expect(JSON.stringify(built)).not.toMatch(/acme\.test|spaces\/AAAA/)
        expect(addressesIn(built.document)).toEqual([])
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
