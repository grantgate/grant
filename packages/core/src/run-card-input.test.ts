// SPDX-License-Identifier: Apache-2.0
import { plainText, renderCard, renderGoogleChat } from '@grantgate/card-model'
import type { Channel } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { selectCardTemplate } from './release-card.ts'
import {
    approval,
    at,
    bob,
    configOf,
    factsOf,
    finished,
    gone,
    keptChange,
    nameless,
    type Options,
    people,
    release,
    run,
    TOKEN
} from './run-card.fixtures.ts'
import { approvalButtons, type ReasonWording, runCardInput } from './run-card-input.ts'
import { runReleaseSnapshot } from './run-release-snapshot.ts'

/** The card as the channel would get it, and its text, one line for each thing it says. */
function cardOf(options: Options & { channel?: string } = {}) {
    const facts = factsOf(options)
    const channel = facts.config.channels.find((each) => each.id === (options.channel ?? 'releases'))

    if (!channel) throw new Error('No such channel')

    const { input, warnings } = runCardInput({ ...facts, channel, revision: 4 })
    const document = renderCard(
        selectCardTemplate(facts.config, facts.placement.event, channel, facts.release.releaseTypeId),
        input
    )
    const lines = document.blocks.flatMap((block) => {
        switch (block.type) {
            case 'header':
                return [block.title, block.subtitle ?? '']
            case 'status':
                return [`${block.label}${block.text ? ` · ${block.text}` : ''}`]
            case 'text':
                return [plainText(block.text)]
            case 'facts':
                return block.items.map((fact) => `${fact.label}: ${fact.value}`)
            case 'list':
                return block.items.map((item) => plainText(item))
            case 'links':
                return block.items.map((link) => `${link.label} <${link.url}>`)
            default:
                return []
        }
    })

    return { input, warnings, document, lines, text: JSON.stringify(document) }
}

const PAGE = 'https://grant.example.com/projects/web/releases/0193d1f2-0000-7000-8000-0000000000e1?org=org-1'

const RUN_PAGE = 'https://grant.example.com/projects/web/runs/7?org=org-1'

describe('the buttons of the card that asks', () => {
    const buttons = (options: Options = {}, channel = 'releases') => {
        const facts = factsOf({ card: 'approval', ...options })

        return approvalButtons(facts, facts.config.channels.find(({ id }) => id === channel) as Channel)
    }
    const shown = (made: ReturnType<typeof buttons>) =>
        made?.auto?.map(({ label, style, payload, url }) => [label, style, payload, url])

    it('are links to the run’s page, one for each way to decide, in the channel’s words', () => {
        expect(shown(buttons())).toEqual([
            ['Approve', 'primary', null, `${RUN_PAGE}&intent=approve`],
            ['Reject', 'default', null, `${RUN_PAGE}&intent=reject`]
        ])
        expect(shown(buttons({}, 'oncall'))?.map(([label]) => label)).toEqual(['อนุมัติ', 'ปฏิเสธ'])
    })

    it('offer cancelling where a card lists it, and nothing listed for another run', () => {
        const { resolve } = buttons() ?? {}
        const { actionId, environmentId } = run()
        const own = { actionId, ...(environmentId && { environmentId }) }

        expect(resolve?.({ op: 'cancel' })?.url).toBe(`${RUN_PAGE}&intent=cancel`)
        expect(resolve?.({ op: 'approve', ...own })?.url).toBe(`${RUN_PAGE}&intent=approve`)
        expect(resolve?.({ op: 'approve', actionId: 'another' })).toBeUndefined()
        expect(resolve?.({ op: 'reject', environmentId: 'elsewhere' })).toBeUndefined()
        expect(resolve?.({ op: 'run', ...own })).toBeUndefined()
    })

    const labels = (options: Options) => shown(buttons(options))?.map(([label]) => label)
    const superseded = release({ status: 'superseded' })

    // The route answers to the release's status at the approval that would send the run, and at no earlier one.
    it.each<[string, Options, string[]]>([
        ['superseded, at the last approval', { release: superseded }, ['Reject']],
        ['being built again, at the last approval', { release: release({ status: 'building' }) }, ['Reject']],
        [
            'superseded, with an approval to come after this one',
            { release: superseded, people: people({ decisions: [] }) },
            ['Approve', 'Reject']
        ],
        [
            'superseded, and the action takes such a release',
            {
                release: superseded,
                config: configOf((document) => {
                    document.actions[0].availability.releaseStatuses = ['ready', 'superseded']
                })
            },
            ['Approve', 'Reject']
        ]
    ])('offer what the route would take of a release %s', (_how, options, offered) => {
        expect(labels(options)).toEqual(offered)
    })

    it.each<[string, Options]>([
        ['its release has been built again', { release: release({ revision: run().releaseRevision + 1 }) }],
        [
            'its action is gone from the configuration',
            {
                config: configOf((document) => {
                    document.actions[0].id = 'another'
                })
            }
        ],
        [
            'its environment is gone from the configuration',
            {
                config: configOf((document) => {
                    for (const environment of document.environments) environment.id = `new-${environment.id}`
                })
            }
        ]
    ])('offer no vote, and still cancelling, once %s', (_why, options) => {
        const made = buttons(options)

        expect(shown(made)).toEqual([])
        expect(made?.resolve?.({ op: 'approve' })).toBeUndefined()
        expect(made?.resolve?.({ op: 'reject' })).toBeUndefined()
        expect(made?.resolve?.({ op: 'cancel' })?.url).toBe(`${RUN_PAGE}&intent=cancel`)
    })

    it.each<[string, Options]>([
        ['the run no longer waits', { run: run({ status: 'queued', queued: true }) }],
        ['its deadline has passed', { run: run({ expiresAt: at('10:59') }) }],
        ['the card is the release’s', { run: finished(), card: 'release' }]
    ])('are none once %s', (_when, options) => {
        expect(buttons(options)).toBeUndefined()
    })
})

describe('a run’s card', () => {
    it('asks for approval with who asked, why, and what has been decided', () => {
        const { input, lines } = cardOf()

        expect(input.cardKey).toBe('run:0193d1f2-0000-7000-8000-0000000000f1')
        expect(lines).toEqual([
            'Approval needed: Deploy',
            'Web · v1.4.2 · Production',
            'Awaiting approval · 1 of 2',
            'Requested by: Alice',
            'Reason: Hotfix for checkout',
            expect.stringContaining('Expires: '),
            expect.stringMatching(/^Bob approved · /),
            `Open in Grant <${RUN_PAGE}>`
        ])
    })

    it('counts, of a waiting run, only the approvals that still count', () => {
        const decisions = [approval(bob, { counts: false }), approval(nameless)]
        const card = cardOf({ people: people({ decisions }) })

        expect(card.lines).toContain('Awaiting approval · 1 of 2')
        expect(card.input.context.approval).toMatchObject({
            received: 1n,
            remaining: 1n,
            approvers: [{ name: 'carol@acme.test' }]
        })
        // What was decided is still listed.
        expect(card.lines).toContainEqual(expect.stringMatching(/^Bob approved · /))
    })

    it('stays as the approval left it while the run goes on, whoever has lost their role since', () => {
        const then = people({ decisions: [approval(bob), approval(nameless)] })
        const since = people({ decisions: [approval(bob, { counts: false }), approval(nameless)] })
        const queued = cardOf({ run: run({ status: 'queued' }), people: then })

        expect(queued.lines).toContain('Queued · 2 of 2')
        expect(queued.lines.join('\n')).not.toContain('Expires')
        expect(cardOf({ run: run({ status: 'queued' }), people: since }).document).toEqual(queued.document)

        for (const later of [
            run({ status: 'running', sent: true, startedAt: at('10:10') }),
            finished({ externalUrl: 'https://ci.example.com/runs/1' }),
            finished({ status: 'failed' })
        ]) {
            const card = cardOf({ run: later, people: { ...since, endedBy: bob }, card: 'approval' })

            expect(card.document).toEqual(queued.document)
        }
    })

    it('says who rejected or cancelled a run that was never sent, or that it expired', () => {
        const rejected = people({ decisions: [approval(bob, { decision: 'rejected' })] })

        expect(cardOf({ run: run({ status: 'rejected' }), people: rejected }).lines).toContain(
            'Rejected by Bob · 0 of 2'
        )
        expect(
            cardOf({ run: run({ status: 'cancelled' }), people: people({ endedBy: nameless }) }).lines
        ).toContain('Cancelled by carol@acme.test · 1 of 2')
        expect(cardOf({ run: run({ status: 'expired' }) }).lines).toContain('Expired · 1 of 2')
        expect(cardOf({ run: run({ status: 'dispatch_failed' }) }).lines).toContain('Failed · 2 of 2')
    })

    it.each([
        ['releases', 'Unknown user', 'Rejected by Unknown user · 0 of 2'],
        ['oncall', 'ไม่ทราบชื่อผู้ใช้', 'ถูกปฏิเสธโดย ไม่ทราบชื่อผู้ใช้ · 0 จาก 2']
    ])('names a decision of someone Grant no longer has, in %s', (channel, name, status) => {
        const decisions = [approval(gone, { decision: 'rejected', counts: false })]
        const card = cardOf({ run: run({ status: 'rejected' }), people: people({ decisions }), channel })

        expect(card.lines).toContain(status)
        expect(card.lines).toContainEqual(expect.stringContaining(`${name} `))
        expect(card.input.lists?.approvals).toEqual([
            { name, decision: expect.any(String), at: expect.any(String) }
        ])
        for (const ended of [run({ status: 'cancelled' }), finished()]) {
            const facts = { run: ended, people: people({ endedBy: gone }), channel }

            expect(cardOf(facts).input.statusBy, ended.status).toBe(name)
        }
    })

    it('gives each listed decision the address that was verified', () => {
        const { input } = cardOf({ people: people({ decisions: [approval(bob), approval(nameless)] }) })

        expect(input.lists?.approvals).toEqual([
            { name: 'Bob', decision: 'approved', at: '2026-12-11T10:05:00.000Z' },
            {
                name: 'carol@acme.test',
                email: 'carol@acme.test',
                decision: 'approved',
                at: '2026-12-11T10:05:00.000Z'
            }
        ])
    })

    it('says who finished a run by hand, and who asked for it', () => {
        const card = cardOf({ run: finished(), people: people({ endedBy: bob }) })

        expect(card.lines).toContain('Succeeded by Bob')
        expect(card.lines).toContain('Requested by: Alice')
        expect(card.input.context.actor).toMatchObject({ name: 'Alice', source: 'web' })
    })

    it('leaves the requester out when Grant has neither their name nor an address', () => {
        const card = cardOf({ run: finished(), people: people({ requester: null }) })

        expect(card.lines.join('\n')).not.toContain('Requested by')
    })

    it('titles a finished run by the action’s own words, or else as 03 §8.8 does', () => {
        expect(cardOf({ run: finished() }).lines).toEqual([
            'Deploy succeeded: v1.4.2',
            'Web · Production',
            'Succeeded',
            'Requested by: Alice',
            'Duration: 4m 12s',
            `Open in Grant <${PAGE}>`
        ])
        expect(cardOf({ run: finished({ status: 'timed_out' }) }).lines[0]).toBe('Deploy timed out: v1.4.2')
        expect(cardOf({ run: finished({ status: 'dispatch_failed' }) }).lines[0]).toBe(
            'Deploy failed: v1.4.2'
        )
        expect(cardOf({ run: finished({ status: 'cancelled' }) }).lines[0]).toBe('Deploy cancelled: v1.4.2')
        expect(cardOf({ run: finished(), channel: 'oncall' }).lines[0]).toBe('Deploy สำเร็จ: v1.4.2')

        const written = configOf((document) => {
            document.actions[0].result = {
                titles: { succeeded: '{{ release.tag }} is live', failed: 'Broke at {{ run.number }}' },
                note: 'Check {{ environment.name }}'
            }
        })

        expect(cardOf({ run: finished(), config: written }).lines).toEqual(
            expect.arrayContaining(['v1.4.2 is live: v1.4.2', 'Next: Check Production'])
        )
        expect(cardOf({ run: finished({ status: 'dispatch_failed' }), config: written }).lines[0]).toBe(
            'Broke at 7: v1.4.2'
        )
    })

    it('shows the list or map Grant does not record yet, whatever a default says', () => {
        const note = (name: string, filter = " | default('none')") => {
            const config = configOf((document) => {
                document.actions[0].result = { note: `{{ ${name}${filter} }}` }
            })

            return cardOf({ run: finished(), config }).input.context.result as { note: string | null }
        }

        for (const filter of ['', " | default('none')"]) {
            expect(note('release.changedPaths', filter).note).toBe('[]')
            expect(note('release.pullRequests', filter).note).toBe('[]')
            expect(note('release.succeededEnvironments', filter).note).toBe('[]')
            expect(note('actor.roles', filter).note).toBe('[]')
            expect(note('actor.groups', filter).note).toBe('[]')
            expect(note('release.deployments', filter).note).toBe(
                '{"production":{"finishedAt":null,"runNumber":null,"status":null}}'
            )
        }
    })

    it('keeps a title one line, however its text is written and whatever it reads', () => {
        const config = configOf((document) => {
            document.actions[0].result = {
                titles: { succeeded: '{{ release.tag }}\nis\n\n  {{ run.reason }}' }
            }
        })
        const card = cardOf({ run: finished({ reason: 'live\r\nnow' }), config })

        expect(card.lines[0]).toBe('v1.4.2 is live now: v1.4.2')
    })

    it('warns of a result text that reads an input, which it writes as if empty', () => {
        const config = configOf((document) => {
            document.actions[0].result = {
                titles: { succeeded: "Ticket {{ inputs.ticket | default('none') }}" },
                note: 'Ask {{ run.requestedBy.name }} about inputs'
            }
        })
        const card = cardOf({ run: finished(), config })

        expect(card.lines).toEqual(
            expect.arrayContaining(['Ticket none: v1.4.2', 'Next: Ask Alice about inputs'])
        )
        expect(card.warnings).toEqual([
            {
                code: 'CARD-208',
                message: expect.stringContaining('reads an input'),
                path: 'result.titles.succeeded'
            }
        ])
    })

    it('warns of a result text that reads what a later build replaced', () => {
        const config = configOf((document) => {
            document.actions[0].result = {
                titles: { succeeded: '{{ release.tag }} is live' },
                note: "Migration: {{ release.fields.track | default('none') }}"
            }
        })
        const card = cardOf({ run: finished(), config, release: release({ revision: 2 }) })

        expect(card.lines).toContain('Next: Migration: none')
        expect(card.warnings).toMatchObject([{ code: 'CARD-208', path: 'result.note' }])
        expect(card.warnings[0]?.message).toContain('Take the value out of the text')
        expect(cardOf({ run: finished(), config }).warnings).toEqual([])
    })

    it.each([
        'release.authors | json',
        'release.buildUrl',
        'release.changes | json',
        'release.changesTruncated'
    ])('warns of a result text that reads %s of a build since replaced', (name) => {
        const config = configOf((document) => {
            document.actions[0].result = { note: `By {{ ${name} }}` }
        })
        const card = cardOf({ run: finished(), config, release: release({ revision: 2 }) })

        expect(card.warnings).toMatchObject([{ code: 'CARD-208', path: 'result.note' }])
        expect(cardOf({ run: finished(), config }).warnings).toEqual([])
    })

    it('warns of a result text that reads the whole release after a later build', () => {
        const config = configOf((document) => {
            document.actions[0].result = { note: '{{ release | json }}' }
        })
        const card = cardOf({ run: finished(), config, release: release({ revision: 2 }) })

        expect(card.warnings).toMatchObject([{ code: 'CARD-208', path: 'result.note' }])
        expect(cardOf({ run: finished(), config }).warnings).toEqual([])
    })

    it('hides a link with a user in it that a result text puts together', () => {
        const link = 'https://{{ run.reason }}@ci.example.com/'
        const config = configOf((document) => {
            document.actions[0].result = { titles: { succeeded: `See ${link}` }, note: `At ${link}` }
        })
        const card = cardOf({ run: finished({ reason: 'user:hunter2' }), config })

        expect(card.lines).toContain('See [REDACTED:link]: v1.4.2')
        expect(card.lines).toContain('Next: At [REDACTED:link]')
    })

    it('shows no token, and no link that carries a credential, and says which link it left out', () => {
        const config = configOf((document) => {
            document.actions[0].result = { titles: { succeeded: `Done ${TOKEN}` }, note: '{{ run.reason }}' }
        })
        const card = cardOf({
            run: finished({ reason: `Using ${TOKEN}`, externalUrl: 'https://u:hunter2@ci.example.com/1' }),
            release: release({ url: `https://acme.test/notes?token=${TOKEN}` }),
            config
        })

        expect(`${card.text}${JSON.stringify(card.warnings)}`).not.toContain(TOKEN)
        expect(card.text).not.toContain('ci.example.com')
        expect(card.lines).toContain('Next: Using [REDACTED:github-token]')
        expect(card.input.urls).toEqual({ openInGrant: PAGE, release: PAGE })
        expect(card.warnings.map(({ code, path }) => [code, path])).toEqual([
            ['CARD-208', 'urls.releaseNotes'],
            ['CARD-208', 'urls.runLog']
        ])
        expect(JSON.stringify(card.warnings)).not.toContain('hunter2')
    })

    it('hides a credential in the name of whoever decided or ended a run', () => {
        const hostile = { id: 'u-mallory', name: `Mallory ${TOKEN}`, email: 'mallory@acme.test' }
        const decided = people({ requester: hostile, decisions: [approval(hostile)], endedBy: hostile })

        for (const options of [
            {},
            { run: run({ status: 'rejected' }), decisions: 'rejected' as const },
            { run: run({ status: 'cancelled' }) },
            { run: finished() }
        ]) {
            const card = cardOf({
                ...options,
                people: options.decisions
                    ? { ...decided, decisions: [approval(hostile, { decision: options.decisions })] }
                    : decided
            })

            expect(
                JSON.stringify(card.input, (_, value) => (typeof value === 'bigint' ? `${value}` : value))
            ).not.toContain(TOKEN)
            expect(card.text).not.toContain(TOKEN)
        }
    })

    it('links a finished run’s log and the release’s notes', () => {
        const card = cardOf({
            run: finished({ externalUrl: 'https://ci.example.com/runs/1' }),
            release: release({ url: 'https://acme.test/notes' })
        })

        expect(card.input.urls).toMatchObject({
            runLog: 'https://ci.example.com/runs/1',
            releaseNotes: 'https://acme.test/notes'
        })
        expect(card.warnings).toEqual([])
    })

    it('leaves out a result text it cannot render, and says so', () => {
        const config = configOf((document) => {
            document.actions[0].result = { titles: { succeeded: "{{ release.tag | date('date') }}" } }
        })
        const card = cardOf({ run: finished(), config })

        expect(card.lines[0]).toBe('Deploy succeeded: v1.4.2')
        expect(card.warnings).toMatchObject([{ code: 'CARD-208', path: 'result.titles.succeeded' }])
        expect(card.warnings[0]?.message).toContain('Correct that text')
    })

    it('says a cancelled run may still be running only when it was cancelled unsure', () => {
        const unsure = finished({
            status: 'cancelled',
            startedAt: null,
            result: { error: { code: 'cancelled_unconfirmed', message: 'It may still be working there.' } }
        })
        const ended = people({ endedBy: bob })

        expect(cardOf({ run: unsure, people: ended }).lines).toContain(
            'Cancelled by Bob (may still be running)'
        )
        expect(cardOf({ run: finished({ status: 'cancelled' }), people: ended }).lines).toContain(
            'Cancelled by Bob'
        )
    })

    it('shows of a replaced build what the run kept of it, and warns only of what it did not', () => {
        const config = configOf((document) => {
            document.actions[0].result = {
                titles: { succeeded: '{{ release.fields.track }} {{ release.commit.shortSha }}' },
                note: "{{ release.status | default('unknown') }}"
            }
            document.cards = [
                {
                    event: 'run.finished',
                    blocks: [
                        { type: 'header', title: '{{ result.title }}' },
                        {
                            type: 'facts',
                            includeReleaseFields: true,
                            items: [
                                { label: 'Commit', value: '{{ release.commit.shortSha }}' },
                                { label: 'Status', value: '{{ result.note }}' }
                            ]
                        },
                        { type: 'links', items: ['release_notes'] }
                    ]
                }
            ]
        })
        const built = release({ url: 'https://acme.test/notes' })
        const snapshot = runReleaseSnapshot(built, config.releaseTypes[0])
        const later = release({ revision: 2, commitSha: 'e'.repeat(40), fields: { track: 'beta' } })
        const card = cardOf({ run: finished(), config, release: later, snapshot })

        expect(card.lines).toEqual(
            expect.arrayContaining([
                'stable a1b2c3d4e',
                'Image: ghcr.io/acme/web:1.4.2',
                'Commit: a1b2c3d4e',
                'Status: unknown',
                'Release notes <https://acme.test/notes>'
            ])
        )
        expect(card.warnings).toMatchObject([{ code: 'CARD-208', path: 'result.note' }])
    })

    it('warns by its name of what a replaced build had that the run did not keep', () => {
        const reading = (note: string) =>
            configOf((document) => {
                document.releaseTypes[0].fields.push({
                    key: 'internal',
                    label: 'Internal',
                    type: 'text',
                    showOnCard: false
                })
                document.actions[0].result = { note }
            })
        const built = release({ fields: { track: 'stable', internal: 'yes' } })
        const snapshot = runReleaseSnapshot(built, reading('').releaseTypes[0])
        const warned = (note: string, kept = snapshot) =>
            cardOf({
                run: finished(),
                config: reading(note),
                release: release({ revision: 2 }),
                snapshot: kept
            }).warnings.map(({ path }) => path)

        expect(warned('{{ release.fields.track }} {{ release.commit.sha }} {{ release.url }}')).toEqual([])
        expect(warned('{{ release.authors | join }} {{ release.tag }}')).toEqual([])
        // Hidden from cards, so not kept; and the fields taken whole lack it.
        expect(warned("{{ release.fields.internal | default('none') }}")).toEqual(['result.note'])
        expect(warned('{{ release.fields }}')).toEqual(['result.note'])
        // Left out for size, as all of them are.
        expect(warned('{{ release.fields.track }}', { ...snapshot, fields: {} })).toEqual(['result.note'])
        const { authors: _, ...without } = snapshot
        expect(warned('{{ release.authors | join }}', without)).toEqual(['result.note'])
    })

    it('warns of a list of changes by what the run kept of it', () => {
        const changes = [keptChange(1), keptChange(2)]
        const snapshot = runReleaseSnapshot(release({ changes, changesCount: 2 }), undefined)
        const warned = (name: string, kept = snapshot) =>
            cardOf({
                run: finished(),
                config: configOf((document) => {
                    document.actions[0].result = { note: `{{ ${name} }}` }
                }),
                release: release({ revision: 2 }),
                snapshot: kept
            }).warnings.map(({ path }) => path)
        const cut = { ...snapshot, changesCount: 3 }

        for (const name of ['release.changes | json', 'release.changesTruncated', 'release.buildUrl'])
            expect(warned(name)).toEqual([])
        // Cut short, the list has what stands at a place within it, and is not the list that was run.
        expect(warned('release.changes[1].message', cut)).toEqual([])
        expect(warned('release.changesTruncated', cut)).toEqual([])
        expect(warned('release.changes[2].message', cut)).toEqual(['result.note'])
        expect(warned('release.changes | json', cut)).toEqual(['result.note'])
        // A run made before changes and the build link were kept.
        const { changes: _, changesCount, buildUrl, ...before } = snapshot
        for (const name of ['release.changes[0].message', 'release.changesTruncated', 'release.buildUrl'])
            expect(warned(name, before)).toEqual(['result.note'])
    })

    it('says, after a later build, which link of the run’s release was left off', () => {
        const built = release({ url: `https://acme.test/notes?token=${TOKEN}` })
        const snapshot = runReleaseSnapshot(built, undefined)
        const later = release({ revision: 2, buildUrl: 'https://u:hunter2@ci.example.com/2' })
        const card = cardOf({ run: finished(), release: later, snapshot })

        expect(card.warnings.map(({ path }) => path)).toEqual(['urls.releaseNotes'])
    })

    it('keeps a card of 50 changes written in Thai within what Google Chat takes', () => {
        const message = 'แก้ไขการชำระเงินที่ล้มเหลวเมื่อผู้ใช้กดปุ่มยืนยันซ้ำหลายครั้ง '.repeat(10)
        const changes = Array.from({ length: 50 }, (_, at) =>
            keptChange(at, { message, authorName: 'สมชาย' })
        )
        const config = configOf((document) => {
            document.cards = [
                {
                    event: 'run.finished',
                    blocks: [
                        { type: 'header', title: '{{ result.title }}: {{ release.tag }}' },
                        { type: 'list', source: 'changes', maxItems: 50 }
                    ]
                }
            ]
        })
        const built = release({ changes, changesCount: 50 })
        const snapshot = runReleaseSnapshot(built, config.releaseTypes[0])
        const card = cardOf({ run: finished(), config, release: release({ revision: 2 }), snapshot })

        const { message: sent } = renderGoogleChat(card.document, { mode: 'app', buttonFunction: 'grant' })

        // Its length in UTF-8, without the globals of a browser or of Node: one for each byte.
        const bytes = encodeURIComponent(JSON.stringify(sent)).replace(/%../g, '.').length
        expect(bytes).toBeLessThanOrEqual(32_000)
        // Not by leaving the list out: the newest are there, and the rest are counted.
        expect(JSON.stringify(sent)).toContain('แก้ไขการชำระเงิน')
    })

    it('lists, after a later build, the changes the run had and links its build', () => {
        const config = configOf((document) => {
            document.cards = [
                {
                    event: 'run.finished',
                    blocks: [
                        { type: 'list', source: 'changes', maxItems: 2 },
                        { type: 'links', items: ['build_log'] }
                    ]
                }
            ]
        })
        const built = release({
            changes: [keptChange(1), keptChange(2), keptChange(3)],
            changesCount: 40,
            buildUrl: 'https://ci.example.com/builds/1'
        })
        const later = release({
            revision: 2,
            changes: [keptChange(9)],
            changesCount: 1,
            buildUrl: 'https://ci.example.com/builds/2'
        })
        const snapshot = runReleaseSnapshot(built, config.releaseTypes[0])
        const card = cardOf({ run: finished(), config, release: later, snapshot })

        expect(card.text).toContain('Change 1')
        expect(card.text).toContain('Change 2')
        expect(card.text).toContain('"more":38')
        expect(card.text).not.toContain('Change 9')
        expect(card.input.urls?.buildLog).toBe('https://ci.example.com/builds/1')
        // As the release's own card had them before the later build.
        expect(cardOf({ run: finished(), config, release: built }).text).toBe(card.text)
        // Without a snapshot nothing is listed, and no number of the later build is given.
        const bare = cardOf({ run: finished(), config, release: later })
        expect(bare.input.totals).toEqual({ changes: 0 })
        expect(bare.input.urls?.buildLog).toBeUndefined()
    })

    it('leaves out the build, its link and its fields when the release has been built since', () => {
        const config = configOf((document) => {
            document.cards = [
                {
                    event: 'run.finished',
                    blocks: [
                        { type: 'header', title: '{{ release.tag }}' },
                        {
                            type: 'facts',
                            includeReleaseFields: true,
                            items: [{ label: 'Commit', value: '{{ release.commit.shortSha }}' }]
                        },
                        { type: 'links', items: ['release_notes'] }
                    ]
                }
            ]
        })
        const built = release({ url: 'https://acme.test/notes' })

        expect(cardOf({ run: finished(), config, release: built }).lines).toEqual(
            expect.arrayContaining([
                'Image: ghcr.io/acme/web:1.4.2',
                'Commit: a1b2c3d4e',
                'Release notes <https://acme.test/notes>'
            ])
        )
        const since = cardOf({ run: finished(), config, release: { ...built, revision: 2 } })

        expect(since.lines).toEqual(['v1.4.2', ''])
        expect(since.warnings).toEqual([])
    })
})

describe('a run that a deploy result of the older release route spoke of', () => {
    const config = configOf((document) => {
        document.actions[0].result = {
            titles: { succeeded: 'Live' },
            note: "Watch {{ inputs.ticket | default('the dashboard') }}"
        }
    })

    it('shows the report’s title and note in place of the action’s, with no word on those', () => {
        const reported = { title: 'Deployed', note: 'Smoke test passed' }
        const card = cardOf({ run: finished(), config, reported })

        expect(card.lines).toEqual(expect.arrayContaining(['Deployed: v1.4.2', 'Next: Smoke test passed']))
        expect(card.text).not.toContain('Watch')
        expect(card.warnings).toEqual([])
    })

    it('keeps the action’s own where the report’s is absent or blank', () => {
        const noNote = cardOf({ run: finished(), config, reported: { title: 'Deployed', note: ' \n ' } })
        const noTitle = cardOf({ run: finished(), config, reported: { note: 'Smoke test passed' } })

        expect(noNote.lines).toEqual(
            expect.arrayContaining(['Deployed: v1.4.2', 'Next: Watch the dashboard'])
        )
        expect(noTitle.lines).toEqual(expect.arrayContaining(['Live: v1.4.2', 'Next: Smoke test passed']))
    })

    it('takes them as text: never a template, cut, the title on one line, and no user in a link', () => {
        const card = cardOf({
            run: finished(),
            config,
            reported: {
                title: `{{ project.name }}\n is   live ${'x'.repeat(200)}`,
                note: `{{ release.tag }} https://sam:hunter2@ci.acme.test/1 ${'n'.repeat(600)}`
            }
        })
        const { title, note } = card.input.context.result as { title: string; note: string }

        expect(title).toMatch(/^\{\{ project\.name \}\} is live x+…?$/)
        expect([...title].length).toBeLessThanOrEqual(150)
        expect(note.startsWith('{{ release.tag }} ')).toBe(true)
        expect([...note].length).toBeLessThanOrEqual(500)
        expect(card.text).not.toContain('hunter2')
    })
})

describe('why a run did not succeed', () => {
    const refused = {
        code: 'invalid_request',
        message: 'ship.yml does not declare every input Grant sends.',
        hint: 'Declare every input the action sends under on.workflow_dispatch.inputs.'
    }
    const WHY = `${refused.message} ${refused.hint}`
    const ended = (status: 'failed' | 'timed_out' | 'dispatch_failed', error = refused) =>
        finished({ status, result: { error } })

    it.each(['failed', 'timed_out', 'dispatch_failed'] as const)(
        'says under the status what is stored of a %s run, and what to do',
        (status) => {
            const card = cardOf({ run: ended(status) })

            expect(card.input.context.result).toMatchObject({ error: WHY })
            expect(card.lines.slice(2, 5)).toEqual([expect.any(String), WHY, 'Requested by: Alice'])
        }
    )

    it('says the message alone where there is no advice', () => {
        const error = { code: 'run_timed_out', message: 'Grant ended it.' }

        expect(cardOf({ run: finished({ status: 'timed_out', result: { error } }) }).lines).toContain(
            'Grant ended it.'
        )
    })

    it('has none on a success, whatever was left behind, nor where nothing was stored', () => {
        for (const current of [
            finished({ result: { error: refused } }),
            finished({ status: 'failed', result: { conclusion: 'failed' } }),
            finished({ status: 'failed' })
        ]) {
            const card = cardOf({ run: current })

            expect(card.input.context.result, current.status).toMatchObject({ error: null })
            expect(card.document.blocks.map(({ type }) => type)).not.toContain('text')
            expect(card.warnings).toEqual([])
        }
    })

    it('takes it as text: no credential, no mention or markup, and not past its limit', () => {
        const message = `<users/all> **now** [here](https://evil.example) ${TOKEN}`
        const card = cardOf({ run: ended('failed', { code: 'x', message, hint: 'h'.repeat(2000) }) })
        const { message: sent } = renderGoogleChat(card.document, { mode: 'app', buttonFunction: 'grant' })
        const chat = JSON.stringify(sent)

        expect(card.text).not.toContain(TOKEN)
        expect(card.text).toContain('[REDACTED:')
        expect(chat).toContain('&lt;users/all&gt; **now** [here](https://evil.example)')
        expect(chat).not.toContain('<users/all>')
        expect(chat).not.toContain('<a href=\\"https://evil.example')
        expect(Array.from((card.input.context.result as { error: string }).error)).toHaveLength(1000)
    })

    it('stands beside the title and note that a report gave', () => {
        const reported = { title: 'Web did not go out', note: 'Roll back with the last tag.' }

        expect(cardOf({ run: ended('failed'), reported }).lines).toEqual([
            'Web did not go out: v1.4.2',
            'Web · Production',
            'Failed',
            WHY,
            'Requested by: Alice',
            'Duration: 4m 12s',
            'Next: Roll back with the last tag.',
            `Open in Grant <${PAGE}>`
        ])
    })

    it('is said in the channel’s language where it can be, and kept as stored beside that', () => {
        const until = '2030-01-07T17:00:00.000Z'
        const error = {
            code: 'dispatch_frozen',
            message: 'Frozen.',
            hint: `Wait until ${until}.`,
            instant: until
        }
        const facts = factsOf({ run: finished({ status: 'failed', result: { error } }) })
        const channel = facts.config.channels[0] as Channel
        const made = (wording?: ReasonWording) =>
            runCardInput({ ...facts, channel, revision: 4, ...(wording && { wording }) })

        // A time that the words write, and one in a sentence that stayed as it was stored.
        const said = made(({ hint }, _locale, time) => ({
            message: `**said** ${time(until)} ${TOKEN}`,
            hint
        }))
        const reason = (input?: typeof said.input) =>
            (input?.context.result as { error: string } | undefined)?.error

        expect(reason(said.input)).toMatch(/^\*\*said\*\* 2030-01-0\d \d\d:00 \S+ \[REDACTED:/)
        expect(reason(said.input)).not.toContain(until)
        expect(reason(said.unworded)).toMatch(/^Frozen\. Wait until 2030-01-0\d \d\d:00 \S+\.$/)
        expect(said.unworded).toEqual({
            ...said.input,
            context: { ...said.input.context, result: expect.objectContaining({ title: expect.any(String) }) }
        })
        // Nothing to keep beside it where the words change nothing.
        expect(made(({ message, hint }) => ({ message, hint })).unworded).toBeUndefined()
        expect(made().unworded).toBeUndefined()
    })

    it('says it on the approval card of a request that was never sent', () => {
        const unsent = run({ status: 'dispatch_failed', result: { error: refused } })
        const card = cardOf({ run: unsent })

        expect(card.input.cardKey).toBe(`run:${unsent.id}`)
        expect(card.lines.slice(2, 4)).toEqual(['Failed · 2 of 2', WHY])
    })

    it.each(['approval_expired', 'config_changed', 'release_changed', 'release_failed'])(
        'says of a request that expired why nothing was run: %s',
        (expiredBy) => {
            const current = run({ status: 'expired' })
            const english = cardOf({ run: current, expiredBy })
            const thai = cardOf({ run: current, expiredBy, channel: 'oncall' })

            expect(english.lines[3]).toContain('nothing was run')
            expect(english.lines[3]).toContain('Run the action')
            expect(thai.lines[3]).toContain('จึงยังไม่ได้รันอะไร')
        }
    )

    it('says of an expired request that had one of two approvals that it did not get enough', () => {
        const card = cardOf({ run: run({ status: 'expired' }), expiredBy: 'approval_expired' })

        expect(card.lines.slice(2, 4)).toEqual([
            'Expired · 1 of 2',
            'It did not get enough approvals in time, so nothing was run. Run the action again to ask anew.'
        ])
        expect(card.lines).toContainEqual(expect.stringMatching(/^Bob approved · /))
    })

    it('writes a time the words name in the channel’s zone, and no code marks', () => {
        const until = '2030-01-07T17:00:00.000Z'
        const error = {
            code: 'dispatch_frozen',
            message: `The environment \`production\` is frozen until ${until} (Holiday), so this run was not sent.`,
            hint: 'Start a new run after the freeze ends.',
            instant: until
        }
        const said = (project: string | undefined, channel?: string) => {
            const config = configOf((document) => {
                document.project.timezone = project
            })
            const releases = config.channels[0]
            // Set past validation, as a zone this server does not know would be.
            if (channel && releases) releases.timezone = channel

            return cardOf({ run: finished({ status: 'failed', result: { error } }), config }).lines[3]
        }

        expect(said('Asia/Bangkok')).toBe(
            'The environment production is frozen until 2030-01-08 00:00 Asia/Bangkok (Holiday), so this run was not sent. Start a new run after the freeze ends.'
        )
        expect(said('UTC', 'Asia/Tokyo')).toContain('until 2030-01-08 02:00 Asia/Tokyo (Holiday)')
        // Nothing says a zone, or says one that is none: the reader must not take UTC for their own time.
        expect(said(undefined)).toContain('until 2030-01-07 17:00 UTC (Holiday)')
        expect(said('Asia/Bangkok', 'Mars/Olympus')).toContain('until 2030-01-07 17:00 UTC (Holiday)')
    })

    it('says no reason it does not know, and none of a request still waiting or rejected', () => {
        for (const options of [
            { run: run({ status: 'expired' }) },
            { run: run({ status: 'expired' }), expiredBy: 'toString' },
            { run: run(), expiredBy: 'approval_expired' },
            { run: run({ status: 'rejected', result: { error: refused } }) }
        ]) {
            const card = cardOf(options)

            expect(card.input.context.result, options.run.status).toBeNull()
            expect(card.document.blocks.map(({ type }) => type)).not.toContain('text')
        }
    })

    it('cuts the list of changes before the reason to fit what Google Chat takes', () => {
        const message = 'แก้ไขการชำระเงินที่ล้มเหลวเมื่อผู้ใช้กดปุ่มยืนยันซ้ำหลายครั้ง '.repeat(10)
        const changes = Array.from({ length: 50 }, (_, at) => keptChange(at, { message }))
        const config = configOf((document) => {
            document.cards = [
                {
                    event: 'run.finished',
                    blocks: [
                        { type: 'header', title: '{{ result.title }}' },
                        { type: 'text', text: '{{ result.error }}' },
                        { type: 'list', source: 'changes', maxItems: 50 }
                    ]
                }
            ]
        })
        const why = 'เ'.repeat(490)
        const card = cardOf({
            run: ended('failed', { code: 'x', message: why, hint: '' }),
            config,
            release: release({ changes, changesCount: 50 })
        })
        const { message: sent } = renderGoogleChat(card.document, { mode: 'app', buttonFunction: 'grant' })

        const bytes = encodeURIComponent(JSON.stringify(sent)).replace(/%../g, '.').length
        expect(bytes).toBeLessThanOrEqual(32_000)
        expect(JSON.stringify(sent)).toContain(why)
        // What was cut is the list, to its first few.
        expect(card.document.blocks).toContainEqual(expect.objectContaining({ type: 'list' }))
        expect(JSON.stringify(sent).split('แก้ไขการชำระเงิน').length - 1).toBeLessThan(50 * 10)
    })
})
