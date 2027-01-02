// SPDX-License-Identifier: Apache-2.0
// Exporting a project (03 §21, 14 §2.4): what import reads back, with a placeholder wherever a value belongs
// to this installation or these people.

import { describe, expect, it } from 'vitest'
import { minimal } from './examples.fixtures.ts'
import { bindExport, readExport, targetIsSecretName, valuePlaceholderProblem } from './export.ts'
import { addressesIn, buildExport, holdsAddress, mentionsOf } from './export-build.ts'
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
            // Read by a source and dispatched with by an action: no one capability says what it needs.
            CONNECTION_GITHUB: {
                type: 'connection',
                connectorKind: 'github',
                description: 'The github connection used by source repo, action deploy'
            },
            CONNECTION_GOOGLE_CHAT: {
                type: 'connection',
                capability: 'notifier',
                connectorKind: 'google_chat',
                description:
                    'The google_chat connection used by channel releases, channel teams, channel gc and 1 more'
            },
            CONNECTION: {
                type: 'connection',
                description: 'The connection used by the health check of environment production'
            },
            CONNECTION_2: {
                type: 'connection',
                description: 'The connection used by the options of input region of action deploy'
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
                description: 'The people who may approve runs in Production, one email each'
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

    it('names a connection by the kind any of its uses says, whichever comes first', () => {
        const built = buildExport(
            published((document) => {
                // The health check comes first and names no kind; the action after it does.
                document.actions[0].executor.connection = MONITOR
            }),
            options
        )

        expect(built.placeholders.CONNECTION_GITHUB_2).toEqual({
            type: 'connection',
            capability: 'executor',
            connectorKind: 'github',
            description:
                'The github connection used by the health check of environment production, action deploy'
        })
    })

    it('cuts a description written from many places to what import takes', () => {
        const key = `k${'x'.repeat(30)}`
        const built = buildExport(
            published((document) => {
                const action = document.actions[0]

                action.id = `a${'x'.repeat(34)}`
                document.rules = []
                action.inputs = [1, 2, 3, 4].map((at) => ({
                    ...cloneJson(action.inputs[0]),
                    key: `${key.slice(0, -1)}${at}`
                }))
            }),
            options
        )
        const description = built.placeholders.CONNECTION_2?.description as string

        expect(description).toHaveLength(300)
        expect(description.endsWith('…')).toBe(true)
        expect(readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' }).issues).toEqual([])
    })

    it('never lets a value written as a secret input’s default out', () => {
        const config = published((document) => {
            document.actions[0].inputs = [
                { key: 'token', label: 'Token', type: 'secret', default: 's3cr3t-text' },
                { key: 'keys', label: 'Keys', type: 'secret', default: ['s3cr3t-item'] },
                { key: 'from', label: 'From', type: 'secret', default: { expr: "'s3cr3t-expr'" } },
                { key: 'note', label: 'Note', type: 'text', default: 'kept' }
            ]
        })
        const built = buildExport(config, options)

        expect(JSON.stringify(built)).not.toContain('s3cr3t')
        expect(built.document.actions[0]?.inputs.map((input) => input.default)).toEqual([
            null,
            null,
            null,
            'kept'
        ])
        // What was read to be exported is as it was.
        expect(config.actions[0]?.inputs[0]?.default).toBe('s3cr3t-text')
        expect(readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' }).issues).toEqual([])
    })

    it('never lets a webhook URL written as a channel’s target out, chosen or not', () => {
        const url = 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=K&token=T'
        const built = buildExport(
            published((document) => {
                document.channels.push({ id: 'direct', kind: 'webhook', target: url })
            }),
            options
        )

        expect(JSON.stringify(built)).not.toContain('token=T')
        expect(built.placeholders.CHANNEL_DIRECT_TARGET).toMatchObject({
            type: 'value',
            description: 'The name of the secret holding the webhook URL channel direct posts to'
        })
        expect(built.placeholders.CHANNEL_DIRECT_TARGET).toMatchObject({
            example: 'RELEASE_HOOK_URL',
            pattern: '^[A-Z][A-Z0-9_]{0,63}$'
        })
        // A target shaped as a secret's name stays: it names where the URL is kept.
        expect(built.document.channels[1]?.target).toBe('RELEASE_HOOK_URL')

        // Whoever imports gives the secret's name; the URL itself is refused.
        const read = readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' })
        expect(bindExport(read, { CHANNEL_DIRECT_TARGET: url }).issues).toMatchObject([
            { code: 'CFG-608', path: 'placeholders.CHANNEL_DIRECT_TARGET' }
        ])
        expect(bindExport(read, { CHANNEL_DIRECT_TARGET: 'DIRECT_HOOK_URL' }).issues).toEqual([])
    })

    it.each([
        ['a webhook URL', 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=k-31&token=t-31'],
        ['the URL encoded', 'https%3A%2F%2Fchat.googleapis.com%2Fv1%3Ftoken%3Dt-31'],
        ['a token alone', 'AbC-t-31_k-31']
    ])('never lets %s written as an app channel’s target out, chosen or not', (_, written) => {
        const built = buildExport(
            published((document) => {
                document.channels[0].target = written
            }),
            options
        )

        expect(JSON.stringify(built)).not.toMatch(/k-31|t-31/)
        expect(built.document.channels[0]?.target).toBe('${CHANNEL_RELEASES_TARGET}')
        // Not a webhook channel's: what is asked of whoever imports is the space.
        expect(built.placeholders.CHANNEL_RELEASES_TARGET).toEqual({
            type: 'value',
            description: 'Where channel Releases (google_chat) posts',
            multiple: false,
            optional: false
        })
        expect(readExport(JSON.parse(JSON.stringify(built)), { grantVersion: '0.1.0' }).issues).toEqual([])
    })

    it('reads a webhook target that is a placeholder as a secret’s name still to be given', () => {
        expect(targetIsSecretName({ kind: 'webhook', target: '${CHANNEL_DIRECT_TARGET}' })).toBe(true)
        expect(targetIsSecretName({ kind: 'webhook', target: 'RELEASE_HOOK_URL' })).toBe(true)
        expect(targetIsSecretName({ kind: 'webhook', target: 'https://hooks.acme.test/T' })).toBe(false)
        expect(targetIsSecretName({ kind: 'email', mode: 'webhook', target: '${MAIL}' })).toBe(false)
    })

    it('leaves a repository out of every source that names it, under one placeholder', () => {
        const built = buildExport(
            published((document) => {
                document.sources.push({
                    id: 'mirror',
                    connection: GITHUB_OTHER,
                    kind: 'github',
                    repo: 'ACME/docs'
                })
            }),
            { ...options, choices: { repos: ['repo'] } }
        )

        expect(built.document.sources.map((source) => source.repo)).toEqual(['${REPO_REPO}', '${REPO_REPO}'])
        expect(mentionsOf(built.document, 'acme/docs')).toEqual([])
    })

    it('shares a placeholder only between lists of the same people for the same right', () => {
        const built = buildExport(
            published((document) => {
                document.actions.push({
                    ...cloneJson(document.actions[0]),
                    id: 'rollback',
                    label: 'Rollback',
                    inputs: []
                })
                document.environments[0].policies.approvals.approvers.users = [
                    'ann@acme.test',
                    'bo@acme.test'
                ]
            }),
            { ...options, choices: { users: true } }
        )

        // Running Deploy and Rollback is one right; approving production is another, though the same people.
        expect(built.placeholders.RUNNERS_DEPLOY).toMatchObject({
            description: 'The people who may run Deploy, Rollback, one email each'
        })
        expect(built.document.actions[1]?.guards.run.users).toEqual(['${RUNNERS_DEPLOY}'])
        expect(built.document.environments[0]?.policies.approvals.approvers?.users).toEqual([
            '${ENV_APPROVERS_PRODUCTION}'
        ])
    })

    it('replaces a repository in a workflow action’s config in any case, and only there', () => {
        const built = buildExport(
            published((document) => {
                document.sources[0].repo = 'Acme/Docs'
                document.actions.push({
                    id: 'ping',
                    label: 'Ping',
                    availability: { releaseTypes: ['site'], environments: ['production'] },
                    executor: {
                        kind: 'http.request',
                        config: { url: 'https://hooks.acme.test/ping', repo: 'acme/docs' }
                    }
                })
                document.releaseTypes[0].enrich = {
                    issues: {
                        pattern: '#(\\d+)',
                        urlTemplate: 'https://github.com/acme/docs/issues/{{ id }}'
                    }
                }
            }),
            { ...options, choices: { repos: ['repo'] } }
        )

        expect(built.document.actions[0]?.executor.config).toMatchObject({ repo: '${REPO_REPO}' })
        // To an HTTP request, `repo` is a key like any other: no placeholder can stand in it.
        expect(built.document.actions[1]?.executor.config).toMatchObject({ repo: 'acme/docs' })
        // Where it is still named, an export can say so.
        expect(mentionsOf(built.document, 'Acme/Docs')).toEqual([
            ['releaseTypes', 0, 'enrich', 'issues', 'urlTemplate'],
            ['actions', 1, 'executor', 'config', 'repo']
        ])
        expect(mentionsOf({ other: 'acme/docs-site', also: 'acme/docs.git' }, 'acme/docs')).toEqual([
            ['also']
        ])

        const handWritten = cloneJson(built) as Record<string, any>
        handWritten.document.actions[1].executor.config.repo = '${REPO_REPO}'
        expect(
            readExport(JSON.parse(JSON.stringify(handWritten)), { grantVersion: '0.1.0' }).issues.map(
                (issue) => `${issue.code} ${issue.path}`
            )
        ).toEqual(['CFG-605 document.actions[ping].executor.config.repo'])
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
        // A key is written by a person as much as a value is.
        expect(addressesIn({ mapping: { 'ann@acme.test': 'approver' } })).toEqual([
            ['mapping', 'ann@acme.test']
        ])
    })

    it('tells a git remote, which names a host, from someone’s address', () => {
        const remotes = [
            'git@github.com:acme/shop.git',
            'git@gitlab.acme.test:acme/shop.git',
            'git@ssh.dev.azure.com:v3/org/project/repo',
            'ssh://git@github.com/acme/x.git',
            'clone git+ssh://git@git.acme.test/acme/x then build',
            'deploy@git.acme.test:acme/shop.git'
        ]
        const addresses = [
            'mail git@github.com, then',
            'Escalate to ops@acme.test: they own production',
            'ann@acme.test:admin',
            'Owner ann@acme.test: approves',
            'Escalate to ops@acme.test:24/7 rota',
            'page ann@acme.test:oncall/primary',
            'ssh://git@git.acme.test/x,owner=ann@acme.test',
            'https://api.acme.test/assign?user=ann%40acme.test',
            'ann@my_host.acme.test',
            '"ann smith"@acme.test',
            'GIT@acme.test:oncall',
            'https://dir.acme.test/people/ann@acme.test',
            '/people/ann%40acme.test',
            'Write to ann@acme.test.'
        ]
        // Versions and references that only look like addresses.
        const others = [
            '"@team.lead" approves',
            '""@acme.test',
            'grant-cli@1.0.0-beta.rc',
            'tool@2.0.0-rc.final',
            'uses: org/action@release.candidate',
            'a@b.c1'
        ]

        expect(remotes.filter(holdsAddress)).toEqual([])
        expect(addresses.filter(holdsAddress)).toEqual(addresses)
        expect(others.filter(holdsAddress)).toEqual([])

        // Read around each `@` only: a long string costs as much as its length, not its square (a
        // backtracking pattern took some 24 s on 200 KB, far past the test's time limit).
        expect(holdsAddress(`${'a'.repeat(200_000)}@${'b'.repeat(200_000)}`)).toBe(false)
        expect(holdsAddress('@'.repeat(250_000))).toBe(false)
        // A long run of dots after an `@` is read once (a pattern for trailing dots read it again from every
        // start: some 7 s at this length).
        expect(holdsAddress(`a@${'.'.repeat(200_000)}a`)).toBe(false)
        expect(holdsAddress(`${'x@'.repeat(100_000)}ann@acme.test`)).toBe(true)
        // Each `host:` is followed by the rest of the string, which ends as a remote's path does: only so much
        // of it is read as a path, and that much is no remote's, so the first `@` already answers.
        expect(holdsAddress(`${'git@acme.test:'.repeat(100_000)}acme/x.git`)).toBe(true)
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
