// SPDX-License-Identifier: Apache-2.0
import { plainText, renderCard, renderGoogleChat } from '@grantgate/card-model'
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
import { runCardInput } from './run-card-input.ts'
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

const PAGE = 'https://grant.example.com/projects/web/releases/0193d1f2-0000-7000-8000-0000000000e1'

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
            `Open in Grant <${PAGE}>`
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
        expect(card.input.urls).toEqual({ openInGrant: PAGE })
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
