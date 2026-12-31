// SPDX-License-Identifier: Apache-2.0
import { plainText, renderCard } from '@grantgate/card-model'
import { type Channel, type ProjectConfig, parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import type { DeploymentRun } from './deployments.ts'
import type { ReleaseRecord } from './ports.ts'
import {
    cardReleaseNamespace,
    projectNamespace,
    RELEASE_EVENT_NULLS,
    releaseCardEvent,
    releaseCardInput,
    releaseCardKey,
    releaseEventNamespace,
    releaseNamespace,
    routeEvent,
    selectCardTemplate
} from './release-card.ts'

const CONNECTION = '0193d1f2-0000-7000-8000-00000000c001'

function configOf(change: (document: Record<string, any>) => void = () => {}): ProjectConfig {
    const document: Record<string, any> = {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web', defaultChannel: 'releases', timezone: 'Asia/Bangkok' },
        environments: [{ id: 'production', name: 'Production', protected: true }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web app',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } },
                fields: [
                    { key: 'image', label: 'Image', type: 'image_ref' },
                    { key: 'note', label: 'Note', type: 'text' },
                    { key: 'hidden', label: 'Hidden', type: 'text', showOnCard: false }
                ]
            }
        ],
        channels: [
            { id: 'releases', kind: 'google_chat', connection: CONNECTION, target: 'spaces/AAA' },
            { id: 'oncall', kind: 'google_chat', connection: CONNECTION, target: 'spaces/BBB', locale: 'th' },
            { id: 'audit', kind: 'google_chat', connection: CONNECTION, target: 'spaces/CCC' }
        ]
    }

    change(document)
    const parsed = parseConfig(document)

    if (!parsed.config) {
        throw new Error(JSON.stringify(parsed.issues))
    }

    return parsed.config
}

const release = (overrides: Partial<ReleaseRecord> = {}): ReleaseRecord => ({
    id: '0193d1f2-0000-7000-8000-0000000000r1',
    orgId: '0193d1f2-0000-7000-8000-0000000000o1',
    projectId: '0193d1f2-0000-7000-8000-0000000000p1',
    releaseTypeId: 'web',
    authors: [],
    changes: [],
    changesCount: 0,
    buildUrl: null,
    tag: 'v1.4.2',
    version: {
        scheme: 'semver',
        raw: '1.4.2',
        major: 1,
        minor: 4,
        patch: 2,
        prerelease: ['rc', '1'],
        build: []
    },
    versionSort: 's:1',
    commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    ref: 'main',
    url: 'https://github.com/acme/web/releases/tag/v1.4.2',
    status: 'ready',
    source: 'api',
    fields: { image: 'ghcr.io/acme/web:1.4.2', hidden: 'x' },
    revision: 2,
    configRevisionId: '0193d1f2-0000-7000-8000-0000000000v1',
    announcedBy: 'token:t1',
    supersededBy: null,
    enrichedAt: null,
    readyAt: new Date('2026-12-11T10:00:00Z'),
    createdAt: new Date('2026-12-11T09:00:00Z'),
    updatedAt: new Date('2026-12-11T10:00:00Z'),
    rowVersion: 3,
    buildPending: false,
    buildAttempt: null,
    ...overrides
})

const project = { id: '0193d1f2-0000-7000-8000-0000000000p1', slug: 'web', name: 'Web' }
const activation = (config: ProjectConfig, status = 'ready') => ({
    event: { type: status === 'ready' ? 'release.ready' : 'release.failed', status },
    project: { slug: 'web', name: config.project.name, vars: {} },
    now: new Date('2026-12-11T10:00:00Z')
})

describe('release cards', () => {
    it('shows ready and failed releases, and nothing for the other statuses yet', () => {
        expect(releaseCardEvent('ready')).toBe('release.ready')
        expect(releaseCardEvent('failed')).toBe('release.failed')
        expect(
            ['building', 'superseded', 'withdrawn'].map((status) => releaseCardEvent(status as never))
        ).toEqual([undefined, undefined, undefined])
        expect(releaseCardKey('r1')).toBe('release:r1')
    })

    it('routes an event through matching routes in order until one stops', () => {
        const config = configOf((document) => {
            document.routing = [
                {
                    id: 'failures',
                    when: "event.status == 'failed'",
                    channels: ['oncall', 'releases'],
                    stop: true
                },
                { id: 'all', when: 'true', channels: ['releases', 'audit'] }
            ]
        })

        expect(
            routeEvent(config, activation(config, 'failed')).channels.map((channel) => channel.id)
        ).toEqual(['oncall', 'releases'])
        expect(routeEvent(config, activation(config)).channels.map((channel) => channel.id)).toEqual([
            'releases',
            'audit'
        ])
    })

    it('falls back to the default channel, and to none, when no route matches', () => {
        const routed = configOf((document) => {
            document.routing = [{ id: 'never', when: 'false', channels: ['oncall'] }]
        })
        const silent = configOf((document) => {
            document.project.defaultChannel = null
        })

        expect(routeEvent(routed, activation(routed)).channels.map((channel) => channel.id)).toEqual([
            'releases'
        ])
        expect(routeEvent(silent, activation(silent))).toEqual({ channels: [], failed: [] })

        // A matching route decides alone: the default channel is only for when none matches.
        const elsewhere = configOf((document) => {
            document.routing = [{ id: 'audit', when: 'true', channels: ['audit'] }]
        })

        expect(routeEvent(elsewhere, activation(elsewhere)).channels.map((channel) => channel.id)).toEqual([
            'audit'
        ])
    })

    it('says of a route that a value of the release is too large, and no more of it than is named', () => {
        const config = configOf((document) => {
            document.routing = [{ id: 'one', when: 'event.release.tag == "v1"', channels: ['oncall'] }]
        })
        const base = activation(config)
        const fields = { payload: { 'someone@acme.test': 'x'.repeat(64 * 1024 + 1) } }
        const event = { ...base.event, release: { tag: 'v1', fields } }

        expect(routeEvent(config, { ...base, event })).toMatchObject({
            channels: [],
            failed: [
                {
                    routeId: 'one',
                    code: 'EXP-203',
                    tooLarge: {
                        words: 'Something in this release is too large for the conditions to be read: `event.release.fields.payload`.',
                        field: 'event.release.fields.payload',
                        advice: 'Send less in it when the release is announced.'
                    }
                }
            ]
        })
    })

    it('lets routes written for run events pass release events by, to the default channel', () => {
        // The example of 03 §11.
        const config = configOf((document) => {
            document.routing = [
                {
                    id: 'prod-failures',
                    when: "event.environment.id == 'production' && event.status in ['failed', 'timed_out', 'dispatch_failed']",
                    channels: ['oncall', 'releases'],
                    stop: true
                },
                { id: 'prod', when: 'event.environment.protected', channels: ['releases'] }
            ]
        })
        const releaseEvent = (status: string) => ({
            ...activation(config, status),
            event: {
                ...activation(config, status).event,
                environment: null,
                action: null,
                run: null,
                actor: null
            }
        })

        expect(routeEvent(config, releaseEvent('ready'))).toMatchObject({
            channels: [{ id: 'releases' }],
            failed: []
        })
        expect(routeEvent(config, releaseEvent('failed'))).toMatchObject({
            channels: [{ id: 'releases' }],
            failed: []
        })
    })

    /** A release event, which has no environment, action, run or actor, routed by one `stop` route. */
    const routedBy = (when: string, ...after: object[]) => {
        const config = configOf((document) => {
            document.routing = [{ id: 'one', when, channels: ['oncall'], stop: true }, ...after]
        })
        const base = activation(config)

        return routeEvent(config, {
            ...base,
            event: {
                ...base.event,
                release: { commit: { sha: 'not-a-version' } },
                environment: null,
                action: null,
                run: null,
                actor: null
            }
        })
    }

    it.each([
        "event.environment.id == 'x'",
        'event.run.number > 1',
        "event.actor.name.startsWith('a')",
        "event.environment['id'] == 'x'",
        "event['environment'].id == 'x'",
        "event.action['id'] == 'x'",
        '(event).run.number > 1'
    ])('passes by a route that reads a part a release event lacks: %s', (when) => {
        expect(routedBy(when)).toMatchObject({ channels: [{ id: 'releases' }], failed: [] })
    })

    it('fails closed on a route that only mentions such a part, without reading into it', () => {
        // Nowhere to send, and no falling back to the default channel.
        expect(routedBy("has(event.environment) && project.vars.MISSING == 'y'")).toMatchObject({
            channels: [],
            failed: [{ routeId: 'one', code: 'EXP-200' }]
        })
    })

    // Each of these rules the null out before it reads, so what failed is something else.
    it.each([
        "(event.environment == null || event.environment.id == 'x') && project.vars.MISSING == 'y'",
        "has(event.environment.id) || project.vars.MISSING == 'y'",
        "(event.environment != null ? event.environment.id : project.vars.MISSING) == 'y'",
        "'event.environment.' == 'x' || project.vars.MISSING == 'y'"
    ])('fails closed on a route that only seems to read into such a part: %s', (when) => {
        expect(routedBy(when)).toMatchObject({ channels: [], failed: [{ routeId: 'one', code: 'EXP-200' }] })
    })

    /**
     * A release with no url and no commit, whose `targets` holds text, by a `stop` route and one that takes
     * everything. It has no `hotfix` field.
     */
    const routedBare = (when: string) => {
        const config = configOf((document) => {
            document.routing = [
                { id: 'one', when, channels: ['oncall'], stop: true },
                { id: 'two', when: 'true', channels: ['audit'] }
            ]
        })
        const bare = release({ url: null, commitSha: null, ref: null, fields: { targets: 'web' } })

        return routeEvent(config, {
            ...activation(config),
            event: releaseEventNamespace(bare, config, 'release.ready', [])
        })
    }
    const bothOrders = (left: string, operator: string, right: string) => [
        `${left} ${operator} ${right}`,
        `${right} ${operator} ${left}`
    ]
    const missing = 'event.release.fields.hotfix == true'
    const address = "event.release.url.startsWith('https')"
    const environment = "event.environment.id == 'prod'"

    // Each fails and could have matched, whichever side of it the engine reports.
    it.each([
        ...bothOrders(missing, '||', address),
        ...bothOrders(missing, '||', environment),
        `!(${bothOrders(missing, '&&', "event.release.url.startsWith('h')")[0]})`,
        `!(${bothOrders(missing, '&&', "event.release.url.startsWith('h')")[1]})`,
        'event.release.url in event.release.fields.targets',
        ...bothOrders('event.release.url', '&&', 'event.release.tag'),
        // A null given to a function or an operator is a failure: the author guards it.
        address,
        "event.release.commit.sha.startsWith('a')",
        'size(event.environment) > 0',
        'event.release.tag > 1',
        'event.release.changes[0].sha == "x"',
        "(event.release.url == null || event.release.url == 'x') && project.vars.MISSING == 'y'",
        // A variable of a comprehension is not the namespace it is named for.
        ...bothOrders("[project].exists(event, event.environment.id == 'x')", '||', missing),
        ...bothOrders("[event.release].exists(project, project.url.startsWith('x'))", '||', missing)
    ])('fails closed on a route that fails and could have matched: %s', (when) => {
        expect(routedBare(when)).toMatchObject({ channels: [], failed: [{ routeId: 'one' }] })
    })

    it.each([
        ...bothOrders(environment, '&&', missing),
        "'id' in event.action && event.action.id == 'x'",
        "'id' in event.action ? event.action.id == 'x' : false",
        "event.environment.exists(k, k == 'id')",
        "event.release.url.host == 'x'",
        "'x' in event.release.commit.message",
        'event.release.fields.targets in event.release.url',
        // The guard: false, so nothing fails.
        `event.release.url != null && ${address}`
    ])('passes by a route the values that are null keep from matching: %s', (when) => {
        expect(routedBare(when)).toMatchObject({ channels: [{ id: 'audit' }], failed: [] })
    })

    it('fails closed on a route that can match by something else, which fails', () => {
        const when =
            "event.type == 'run.failed' && event.environment.id == 'x' || event.release.fields.hotfix == true"

        expect(routedBy(when)).toMatchObject({ channels: [], failed: [{ routeId: 'one', code: 'EXP-200' }] })
    })

    // A publish judges routes by this list: it must name what a release event always holds as null.
    it('names every value a release event holds as null, whatever its release has', () => {
        const nulls = (value: unknown, at = ''): string[] =>
            value === null
                ? [at]
                : typeof value === 'object' && !Array.isArray(value)
                  ? Object.entries(value).flatMap(([key, each]) => nulls(each, `${at}.${key}`))
                  : []
        const config = configOf()
        const full = release({
            buildUrl: 'https://ci.acme.test/1',
            version: {
                scheme: 'semver',
                raw: '1.4.2-rc.1+9',
                major: 1,
                minor: 4,
                patch: 2,
                prerelease: ['rc', '1'],
                build: ['9']
            }
        })
        const event = releaseEventNamespace(full, config, 'release.ready', [])

        // Where it has been deployed is the release's own to say, and null only where it has not been.
        const ofEvery = nulls(event).filter((name) => !name.includes('.deployments.'))

        expect(ofEvery.sort()).toEqual(nulls(RELEASE_EVENT_NULLS).sort())
    })

    it('passes by a route about another kind of event, whatever else in it failed', () => {
        expect(
            routedBy("event.environment.id == 'production' && event.release.fields.hotfix == true")
        ).toMatchObject({ channels: [{ id: 'releases' }], failed: [] })
    })

    it('fails closed on a stop route that guards its read of such a part and fails elsewhere', () => {
        const when =
            "(event.environment == null || event.environment['id'] == 'production') && project.vars.MISSING == 'y'"

        // The route after it does not get the card either.
        expect(routedBy(when, { id: 'two', when: 'true', channels: ['releases'] })).toMatchObject({
            channels: [],
            failed: [{ routeId: 'one', code: 'EXP-200' }]
        })
    })

    it('survives a thrown value that refuses to say what it is', () => {
        const config = configOf((document) => {
            document.routing = [{ id: 'broken', when: "project.name == 'x'", channels: ['oncall'] }]
        })
        const hostile = {
            ...activation(config),
            get project(): never {
                throw new Proxy(
                    {},
                    {
                        getPrototypeOf() {
                            throw new Error('no prototype')
                        }
                    }
                )
            }
        }

        expect(routeEvent(config, hostile).failed).toEqual([
            {
                routeId: 'broken',
                message: 'The route condition met an unexpected error.',
                words: { id: 'route.unexpected_error' }
            }
        ])
    })

    it('keeps only the class of what fails a route outside the expression engine', () => {
        const config = configOf((document) => {
            document.routing = [{ id: 'broken', when: "project.name == 'x'", channels: ['oncall'] }]
        })
        const hostile = {
            ...activation(config),
            get project(): never {
                throw new TypeError('bound-secret')
            }
        }

        expect(routeEvent(config, hostile).failed).toEqual([
            {
                routeId: 'broken',
                errorName: 'TypeError',
                message: 'The route condition met an unexpected error.',
                words: { id: 'route.unexpected_error' }
            }
        ])
    })

    it('leaves out a route whose condition fails, and says which', () => {
        const config = configOf((document) => {
            document.project.defaultChannel = null
            document.routing = [
                { id: 'broken', when: "project.vars.MISSING == 'x'", channels: ['oncall'] },
                { id: 'fine', when: 'true', channels: ['audit'] }
            ]
        })
        const routed = routeEvent(config, activation(config))

        expect(routed.channels.map((channel) => channel.id)).toEqual(['audit'])
        expect(routed.failed).toMatchObject([{ routeId: 'broken' }])

        // A failed `stop` route stops the routes after it, and no route failed falls back to the default.
        const stopping = configOf((document) => {
            document.routing = [
                { id: 'prod', when: "event.release.fields.env == 'prod'", channels: ['oncall'], stop: true },
                { id: 'rest', when: 'true', channels: ['audit'] }
            ]
        })
        const fallback = configOf((document) => {
            document.routing = [{ id: 'broken', when: "project.vars.MISSING == 'x'", channels: ['oncall'] }]
        })
        const fieldless = {
            ...activation(stopping),
            event: { ...activation(stopping).event, release: { fields: {} } }
        }

        expect(routeEvent(stopping, fieldless)).toMatchObject({ channels: [], failed: [{ routeId: 'prod' }] })
        expect(routeEvent(fallback, activation(fallback))).toMatchObject({
            channels: [],
            failed: [{ routeId: 'broken' }]
        })
    })

    it('picks the most specific template, then the default one', () => {
        const blocks = (title: string) => [{ type: 'header', title }]
        const config = configOf((document) => {
            document.cards = [
                { event: 'release.ready', channel: null, releaseTypes: [], blocks: blocks('any') },
                { event: 'release.ready', channel: 'oncall', releaseTypes: [], blocks: blocks('oncall') },
                { event: 'release.ready', channel: null, releaseTypes: ['web'], blocks: blocks('web') },
                {
                    event: 'release.ready',
                    channel: 'oncall',
                    releaseTypes: ['web'],
                    blocks: blocks('oncall web'),
                    updateMode: 'thread'
                }
            ]
        })
        const channel = (id: string) =>
            config.channels.find((item) => item.id === id) as ProjectConfig['channels'][0]
        const title = (template: ReturnType<typeof selectCardTemplate>) =>
            (template.blocks[0] as { title: string }).title

        expect(title(selectCardTemplate(config, 'release.ready', channel('oncall'), 'web'))).toBe(
            'oncall web'
        )
        expect(selectCardTemplate(config, 'release.ready', channel('oncall'), 'web').updateMode).toBe(
            'thread'
        )
        expect(title(selectCardTemplate(config, 'release.ready', channel('releases'), 'web'))).toBe('web')
        expect(title(selectCardTemplate(config, 'release.ready', channel('oncall'), 'mobile'))).toBe('oncall')
        expect(title(selectCardTemplate(config, 'release.ready', channel('releases'), 'mobile'))).toBe('any')

        const fallback = selectCardTemplate(config, 'release.failed', channel('oncall'), 'web')

        // The default one, in the channel's language, updating in place.
        expect(fallback).toMatchObject({ event: 'release.failed', updateMode: 'in_place' })
        expect(JSON.stringify(fallback.blocks)).not.toBe(
            JSON.stringify(selectCardTemplate(config, 'release.failed', channel('releases'), 'web').blocks)
        )
    })

    it('renders a release card with the release, its fields on the card and a link to Grant', () => {
        const config = configOf()
        const input = releaseCardInput({
            deploymentRuns: [],
            release: release(),
            config,
            project,
            event: 'release.ready',
            channel: config.channels[0] as ProjectConfig['channels'][0],
            revision: 7,
            baseUrl: 'https://grant.example.com/',
            orgId: 'org-1',
            now: new Date('2026-12-11T10:00:00Z')
        })

        expect(input).toMatchObject({
            cardKey: 'release:0193d1f2-0000-7000-8000-0000000000r1',
            rev: 7,
            locale: 'en',
            timezone: 'Asia/Bangkok',
            releaseFields: [{ label: 'Image', value: 'ghcr.io/acme/web:1.4.2', mono: true }],
            status: null,
            buttons: { auto: [] },
            urls: {
                openInGrant:
                    'https://grant.example.com/projects/web/releases/0193d1f2-0000-7000-8000-0000000000r1?org=org-1',
                releaseNotes: 'https://github.com/acme/web/releases/tag/v1.4.2'
            }
        })
        expect(input.context).toMatchObject({
            now: new Date('2026-12-11T10:00:00Z'),
            run: null,
            freeze: null
        })
        expect(input.context).toMatchObject({
            event: { type: 'release.ready', status: 'ready' },
            project: { slug: 'web', name: 'Web', timezone: 'Asia/Bangkok' },
            release: {
                tag: 'v1.4.2',
                typeName: 'Web app',
                version: { raw: '1.4.2', prerelease: 'rc.1', build: null },
                commit: { shortSha: 'a1b2c3d4e', branch: 'main' }
            }
        })
        expect(
            releaseCardInput({
                deploymentRuns: [],
                release: release({ status: 'failed', url: null }),
                config,
                project,
                event: 'release.failed',
                channel: config.channels[0] as ProjectConfig['channels'][0],
                revision: 7,
                baseUrl: 'https://grant.example.com',
                orgId: 'org-1',
                now: new Date('2026-12-11T10:00:00Z')
            })
        ).toMatchObject({ status: 'failed', urls: { openInGrant: expect.any(String) } })
    })

    it('lists who wrote the release on the default card, with credentials in a name hidden', () => {
        const config = configOf()
        const token = `ghp_${'a'.repeat(36)}`
        const channel = config.channels[0] as ProjectConfig['channels'][0]
        const input = releaseCardInput({
            deploymentRuns: [],
            release: release({
                authors: [
                    { name: 'Ann <b>Lee</b>', login: 'ann', commits: 3 },
                    { name: `Bo ${token}`, login: null, commits: 0 }
                ]
            }),
            config,
            project,
            event: 'release.ready',
            channel,
            revision: 7,
            baseUrl: 'https://grant.example.com',
            orgId: 'org-1',
            now: new Date('2026-12-11T10:00:00Z')
        })
        const card = renderCard(selectCardTemplate(config, 'release.ready', channel, 'web'), input)
        const lists = card.blocks.filter((block) => block.type === 'list')

        expect(input.lists?.authors).toEqual([
            { name: 'Ann <b>Lee</b>', commits: 3 },
            { name: expect.not.stringContaining(token), commits: 0 }
        ])
        expect(JSON.stringify(input)).not.toContain(token)
        // A name is text, never markup, and one with no commits counted stands alone.
        expect(lists.map((block) => block.items.map(plainText))).toContainEqual([
            'Ann <b>Lee</b> · 3 commits',
            expect.not.stringContaining('commit')
        ])
    })

    it('carries the changes and the build link to the default card, with credentials hidden', () => {
        const config = configOf()
        const token = `ghp_${'a'.repeat(36)}`
        const channel = config.channels[0] as ProjectConfig['channels'][0]
        const change = {
            sha: '',
            message: '',
            authorName: null,
            authorLogin: null,
            prNumber: null,
            prUrl: null,
            issueKeys: [],
            committedAt: null
        }
        const input = releaseCardInput({
            deploymentRuns: [],
            release: release({
                changes: [
                    {
                        ...change,
                        sha: 'abcdef0123456789',
                        message: `fix: <b>one</b> ${token}`,
                        prNumber: 4,
                        issueKeys: ['WEB-1']
                    },
                    { ...change, message: 'feat: two', authorName: 'Ann' }
                ],
                changesCount: 2,
                buildUrl: 'https://ci.acme.test/runs/1'
            }),
            config,
            project,
            event: 'release.ready',
            channel,
            revision: 7,
            baseUrl: 'https://grant.example.com',
            orgId: 'org-1',
            now: new Date('2026-12-11T10:00:00Z')
        })
        const card = renderCard(selectCardTemplate(config, 'release.ready', channel, 'web'), input)

        expect(input.lists?.changes).toEqual([
            {
                sha: 'abcdef0123456789',
                shortSha: 'abcdef012',
                message: expect.any(String),
                pr: 4,
                issues: ['WEB-1']
            },
            { sha: '', shortSha: '', message: 'feat: two', author: 'Ann' }
        ])
        expect(input.urls.buildLog).toBe('https://ci.acme.test/runs/1')
        expect(JSON.stringify(input)).not.toContain(token)
        // A release event carries no change list (07 §4.8); the release itself does.
        expect(input.context.event).toMatchObject({ release: { changes: [], buildUrl: expect.any(String) } })
        expect(input.context.release).toMatchObject({ changes: [{ pr: 4 }, { author: 'Ann' }] })

        const changes = card.blocks.find((block) => block.type === 'collapsible')

        expect(changes).toMatchObject({ title: expect.stringContaining('(2)') })
        expect(JSON.stringify(changes)).toContain('fix: <b>one</b>')
        expect(JSON.stringify(card.blocks)).toContain('https://ci.acme.test/runs/1')
    })

    it('gives a condition the newest changes, and says when there are more', () => {
        const change = {
            sha: '',
            authorName: null,
            authorLogin: null,
            prNumber: null,
            prUrl: null,
            issueKeys: [],
            committedAt: null
        }
        const of = (count: number) =>
            releaseNamespace(
                release({
                    changes: Array.from({ length: count }, (_, at) => ({ ...change, message: `c${at}` })),
                    changesCount: count
                }),
                configOf(),
                []
            )

        expect(of(250)).toMatchObject({ changesTruncated: false })
        expect(of(250).changes).toHaveLength(250)
        expect(of(251)).toMatchObject({ changesTruncated: true })
        expect(of(251).changes).toHaveLength(250)
        expect(of(251).changes[0]?.message).toBe('c0')
    })

    it('counts every change on the card, though it carries the newest 250', () => {
        const config = configOf()
        const channel = config.channels[0] as ProjectConfig['channels'][0]
        const change = { sha: '', message: 'a', authorName: null, authorLogin: null, issueKeys: [] }
        const changes = Array.from({ length: 400 }, () => ({
            ...change,
            prNumber: null,
            prUrl: null,
            committedAt: null
        }))
        const input = releaseCardInput({
            deploymentRuns: [],
            release: release({ changes, changesCount: 700 }),
            config,
            project,
            event: 'release.ready',
            channel,
            revision: 7,
            baseUrl: 'https://grant.example.com',
            orgId: 'org-1',
            now: new Date('2026-12-11T10:00:00Z')
        })
        const card = renderCard(selectCardTemplate(config, 'release.ready', channel, 'web'), input)

        expect(card.blocks.find((block) => block.type === 'collapsible')).toMatchObject({
            title: expect.stringContaining('(700)'),
            blocks: [{ type: 'list', more: 650 }]
        })
        // An event carries no change list, so nothing of one says that there are more.
        expect(input.context.event).toMatchObject({ release: { changes: [], changesTruncated: false } })
        expect(input.context.release).toMatchObject({ changesTruncated: true })
    })

    it('carries what is recommended, with a credential in a rule’s reason hidden', () => {
        const config = configOf()
        const token = `ghp_${'a'.repeat(36)}`
        const recommendation = {
            name: 'Deploy · Staging',
            actionId: 'deploy',
            actionLabel: 'Deploy',
            environmentId: 'staging',
            environmentName: 'Staging',
            reason: `Built with ${token}`
        }
        const input = (recommendations?: (typeof recommendation)[]) =>
            releaseCardInput({
                deploymentRuns: [],
                release: release(),
                config,
                project,
                event: 'release.ready',
                channel: config.channels[0] as ProjectConfig['channels'][0],
                revision: 7,
                baseUrl: 'https://grant.example.com',
                orgId: 'org-1',
                now: new Date('2026-12-11T10:00:00Z'),
                recommendations
            })

        expect(input().context.recommendations).toEqual([])
        expect(input([recommendation]).context.recommendations).toMatchObject([{ name: 'Deploy · Staging' }])
        expect(JSON.stringify(input([recommendation]).context.recommendations)).not.toContain(token)
    })

    it('gives the branch a ref names, and none for a tag build', () => {
        const config = configOf()
        const branch = (ref: string | null) => releaseNamespace(release({ ref }), config, []).commit.branch

        expect(branch('refs/heads/main')).toBe('main')
        expect(branch('refs/tags/v1.4.2')).toBeNull()
        expect(branch('v1.4.2')).toBeNull()
        expect(branch(null)).toBeNull()
    })

    it('has every documented path, so a route may ask whether one is null', () => {
        const config = configOf((document) => {
            document.project.defaultChannel = null
            document.routing = [
                {
                    id: 'release-events',
                    when: "event.run == null && event.environment == null && event.release.buildUrl == null && size(event.release.changes) == 0 && event.release.commit.branch == 'main' && event.release.deployments.production.status == null",
                    channels: ['audit']
                }
            ]
        })
        const routed = routeEvent(config, {
            event: releaseEventNamespace(release({ ref: 'refs/heads/main' }), config, 'release.ready', []),
            project: { slug: 'web', name: 'Web', vars: {} },
            now: new Date('2026-12-11T10:00:00Z')
        })

        expect(routed).toMatchObject({ channels: [{ id: 'audit' }], failed: [] })
    })

    it('leaves out a field the release does not have, whatever its key', () => {
        const config = configOf((document) => {
            document.releaseTypes[0].fields.push({ key: 'constructor', label: 'Ctor', type: 'text' })
        })

        expect(
            releaseCardInput({
                deploymentRuns: [],
                release: release({ fields: {} }),
                config,
                project,
                event: 'release.ready',
                channel: config.channels[0] as ProjectConfig['channels'][0],
                revision: 1,
                baseUrl: 'https://grant.example.com',
                orgId: 'org-1',
                now: new Date('2026-12-11T10:00:00Z')
            }).releaseFields
        ).toEqual([])
    })

    it('gives a card no credential that a release was announced with', () => {
        const token = `ghp_${'a'.repeat(36)}`
        const config = configOf((document) => {
            document.releaseTypes[0].fields.push(
                { key: 'docs', label: 'Docs', type: 'url' },
                { key: 'extra', label: 'Extra', type: 'json' }
            )
        })
        const leaky = release({
            tag: `v1.4.2-${token}`,
            version: { scheme: 'semver', raw: `1.4.2-${token}`, prerelease: [token], build: [token] },
            ref: `refs/heads/${token}`,
            url: 'https://ci:hunter2@git.example.com/releases/1',
            fields: {
                note: `use ${token}`,
                docs: 'https://ci:hunter2@docs.example.com/',
                extra: { [token]: 'https://docs.example.com/', at: 'see https://hunter2@x.example/y' }
            }
        })
        const input = releaseCardInput({
            deploymentRuns: [],
            release: leaky,
            config,
            project,
            event: 'release.ready',
            channel: config.channels[0] as ProjectConfig['channels'][0],
            revision: 1,
            baseUrl: 'https://grant.example.com',
            orgId: 'org-1',
            now: new Date('2026-12-11T10:00:00Z')
        })

        // The card's context, its field list and its links.
        const everything = JSON.stringify(input, (_, value) =>
            typeof value === 'bigint' ? `${value}` : value
        )

        expect(everything).not.toContain('hunter2')
        expect(everything).not.toContain(token)
        expect(input.urls.releaseNotes).toBeUndefined()
        expect(input.context.release).toMatchObject({ url: null, fields: { docs: '[REDACTED:link]' } })
        expect(input.releaseFields).toContainEqual({ label: 'Note', value: 'use [REDACTED:github-token]' })
    })

    const routed = (when: string, announced: ReleaseRecord) => {
        const config = configOf((document) => {
            document.routing = [{ id: 'one', when, channels: ['oncall'], stop: true }]
        })

        return routeEvent(config, {
            event: releaseEventNamespace(announced, config, 'release.ready', []),
            project: projectNamespace(project, config),
            now: new Date('2026-12-11T10:00:00Z')
        })
    }

    it.each([
        ["event.release.url.startsWith('ssh://git@git.example.com/')", 'ssh://git@git.example.com/acme/web'],
        ["event.release.url.startsWith('https://')", 'https://ci:hunter2@git.example.com/releases/1']
    ])('judges %s by the url as it was announced, which a card does not show', (when, url) => {
        const announced = release({ url })

        expect(routed(when, announced)).toMatchObject({ channels: [{ id: 'oncall' }], failed: [] })
        expect(cardReleaseNamespace(announced, configOf(), []).url).toBeNull()
    })

    it('says why a route failed without a credential the condition read', () => {
        const token = `ghp_${'a'.repeat(36)}`
        const announced = release({ fields: { note: token } })
        const { failed } = routed('int(event.release.fields.note) > 0', announced)

        expect(failed).toMatchObject([{ routeId: 'one' }])
        expect(JSON.stringify(failed)).not.toContain(token)
    })

    it('reads a release with no commit and fields that are not text', () => {
        const config = configOf()
        const namespace = releaseNamespace(release({ commitSha: null, fields: { note: 3 } }), config, [])

        expect(namespace.commit).toEqual({ sha: null, shortSha: null, message: null, branch: 'main' })
        expect(
            releaseCardInput({
                deploymentRuns: [],
                release: release({ fields: { note: 3 } }),
                config,
                project,
                event: 'release.ready',
                channel: config.channels[0] as ProjectConfig['channels'][0],
                revision: 1,
                baseUrl: 'https://grant.example.com',
                orgId: 'org-1',
                now: new Date('2026-12-11T10:00:00Z')
            }).releaseFields
        ).toEqual([{ label: 'Note', value: '3' }])
    })
})

describe('where a release has been deployed, in cards and routes', () => {
    const config = configOf((document) => {
        document.actions = [
            {
                id: 'ship',
                label: 'Ship',
                availability: { releaseTypes: ['web'], environments: ['production'] },
                executor: { kind: 'manual.checklist', config: { items: [{ id: 'done', text: 'Done' }] } }
            }
        ]
        document.routing = [
            {
                id: 'staged',
                when: "event.release.deployments.production.status == 'succeeded' && 'production' in event.release.succeededEnvironments",
                channels: ['oncall']
            }
        ]
    })
    const ran = (over: Partial<DeploymentRun> = {}): DeploymentRun => ({
        releaseId: release().id,
        environmentId: 'production',
        actionId: 'ship',
        releaseRevision: release().revision,
        number: 4,
        status: 'succeeded',
        finishedAt: new Date('2026-12-11T09:30:00Z'),
        ...over
    })

    it('holds what the runs that count say, by environment', () => {
        const namespace = releaseNamespace(release(), config, [ran()])

        expect(namespace.deployments).toEqual({
            production: { status: 'succeeded', runNumber: 4, finishedAt: ran().finishedAt }
        })
        expect(namespace.succeededEnvironments).toEqual(['production'])
        expect(releaseNamespace(release(), config, []).succeededEnvironments).toEqual([])
    })

    it('routes a release event by them', () => {
        const to = (runs: DeploymentRun[]) =>
            routeEvent(config, {
                ...activation(config),
                event: releaseEventNamespace(release(), config, 'release.ready', runs)
            }).channels.map(({ id }) => id)

        expect(to([ran()])).toEqual(['oncall'])
        // Else it goes to the default channel.
        expect(to([ran({ status: 'failed' })])).toEqual(['releases'])
        expect(to([ran({ releaseRevision: release().revision - 1 })])).toEqual(['releases'])
    })

    it('are written on a card', () => {
        const input = releaseCardInput({
            release: release(),
            config,
            project,
            event: 'release.ready',
            channel: config.channels[0] as Channel,
            revision: 1,
            baseUrl: 'https://grant.example.com',
            orgId: 'org-1',
            now: new Date('2026-12-11T10:00:00Z'),
            deploymentRuns: [ran()]
        })

        expect(input.context.release).toMatchObject({ succeededEnvironments: ['production'] })
    })
})
