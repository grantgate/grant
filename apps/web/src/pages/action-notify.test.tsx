// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Which channels are told of an action's runs besides where the project routes them, on its page.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import {
    draftAt,
    press,
    refetchDraft,
    render,
    scriptedPages,
    sent,
    server,
    settle
} from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const channel = (id: string, name?: string) => ({
    id,
    ...(name && { name }),
    kind: 'google_chat',
    target: 'spaces/x'
})
const channels = [channel('releases', 'Releases'), channel('ops')]
const action = (over: Record<string, unknown> = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: {} },
    ...over
})
const document_ = (notify?: unknown, over: Record<string, unknown> = {}) => ({
    ...starter,
    environments: [{ id: 'production', name: 'Production', color: 'orange' }],
    channels,
    actions: [action(notify === undefined ? {} : { notify })],
    ...over
})
const entry = (events: string[], to: string[]) => ({ events, channels: to })
const ASKED = 'run.awaiting_approval'
const STARTED = 'run.started'
const FINISHED = 'run.finished'

const open = async (document: unknown = document_()) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/actions/deploy?section=notify')
    await settle()
}
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}

const section = () => document.getElementById('section-notify') as HTMLElement
const said = () => section().textContent ?? ''
const line = () => section().querySelector('.fold__line')?.textContent
const rows = () =>
    [...section().querySelectorAll('tbody tr')].map((row) => row.querySelector('th')?.textContent)
const box = (name: string) => {
    const found = section().querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)
    if (!found) throw new Error(`No box "${name}" in: ${said()}`)
    return found
}
const ticked = () =>
    [...section().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
        .filter((each) => each.checked)
        .map((each) => each.getAttribute('aria-label'))
const click = async (name: string) => {
    await act(async () => box(name).click())
    await settle()
}
const saved = () => {
    const body = sent('PUT', '/draft').at(-1)?.body as
        | { document: { actions: Array<{ notify?: unknown }> } }
        | undefined
    if (!body) throw new Error('Nothing was saved')

    return body.document.actions[0]?.notify
}

describe('the channels told of its runs', () => {
    it('is a table of the three events by the project’s channels, ticked as the entries tell', async () => {
        await open(document_([entry([STARTED, FINISHED], ['releases']), entry([FINISHED], ['ops'])]))

        expect([...section().querySelectorAll('thead th')].map((each) => each.textContent)).toEqual([
            'Channel',
            'Needs approval',
            'Starts',
            'Ends'
        ])
        expect(rows()).toEqual(['Releases', 'ops'])
        expect(ticked()).toEqual(['Releases: Starts', 'Releases: Ends', 'ops: Ends'])
        expect(line()).toBe('Also to 2 channels')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('names on each box its column, which a narrow window shows in place of the heads', async () => {
        await open()

        const cells = [...section().querySelectorAll('tbody tr:first-child td')]
        const heads = [...section().querySelectorAll('thead th')].slice(1).map((each) => each.textContent)

        expect(heads).toHaveLength(3)
        expect(cells.map((each) => each.getAttribute('data-label'))).toEqual(heads)
    })

    it('says that a tick only adds to the project’s routing', async () => {
        await open()

        expect(said()).toContain('A tick adds a channel to where the project’s routing sends the news')
    })

    // Only a card edited in place follows its run: any other is posted anew, and only to channels told of
    // that event (`send`, run-cards).
    it('says which channels a tick under Starts does not tell of the end', async () => {
        await open()

        expect(said()).toContain(
            'A channel ticked under Starts sees how the run ends only where Grant can edit the card it posted. On a webhook channel, or where the card replies in a thread or posts anew, tick Ends too.'
        )
    })

    // Of the unsent, `runCardPlacements` gives a release card to one that failed to be sent and asked for
    // no approval, and to none that was rejected, expired or cancelled.
    it('says which runs that end before they are sent are told under Ends', async () => {
        await open()

        expect(said()).toContain(
            'A run that ends before it is sent is told under Ends only if it needed no approval and could not be sent; one that asked for approval updates that card instead, where it can be edited.'
        )
    })

    it('tells two channels of one name apart by their ids, and reads no name that is no text', async () => {
        const named = [channel('a', 'Ops'), channel('b', 'Ops'), { ...channel('c'), name: { th: 'x' } }]

        await open(document_([entry([STARTED], ['b'])], { channels: named }))

        expect(rows()).toEqual(['Ops (a)', 'Ops (b)', 'c'])
        expect(ticked()).toEqual(['Ops (b): Starts'])
    })

    it('writes a tick, and takes `notify` out with the last one', async () => {
        published(document_())
        await open()

        await click('ops: Starts')
        expect(saved()).toEqual([entry([STARTED], ['ops'])])

        await click('ops: Starts')
        expect(saved()).toBeUndefined()
    })

    it('keeps an empty list that is published so', async () => {
        published(document_([]))
        await open(document_([entry([STARTED], ['ops'])]))

        await click('ops: Starts')

        expect(saved()).toEqual([])
    })

    it('changes one channel for one event among several entries, and nothing else', async () => {
        await open(document_([entry([STARTED, FINISHED], ['releases', 'ops'])]))

        await click('ops: Ends')

        expect(saved()).toEqual([entry([STARTED], ['releases', 'ops']), entry([FINISHED], ['releases'])])
    })

    it('writes what is published again once it tells the same', async () => {
        const live = [entry([STARTED, FINISHED], ['releases', 'ops']), entry([FINISHED], ['ops'])]
        published(document_(live))
        await open(document_(live))

        await click('ops: Ends')
        await click('ops: Ends')

        expect(saved()).toEqual(live)
    })

    it.each([
        ['an entry', [{ events: 'all', channels: ['ops'] }, entry([STARTED], ['ops'])]],
        ['an entry with something more', [{ ...entry([ASKED], ['ops']), when: 'x' }]],
        ['an entry with no event', [entry([], ['ops']), entry([STARTED], ['ops'])]],
        ['an entry with no channel', [entry([ASKED], []), entry([STARTED], ['ops'])]]
    ])('leaves %s the table cannot show, and says so', async (_, notify) => {
        await open(document_(notify))

        expect(said()).toContain('Part of what it notifies is not written as the builder can show')
        expect(line()).toBe('Partly not written as it can be shown')

        await click('Releases: Ends')
        expect(saved()).toContainEqual(notify[0])
        expect(saved()).toContainEqual(entry([FINISHED], ['releases']))
    })

    it('leaves what is no list as it is', async () => {
        await open(document_('ops'))

        expect(said()).toContain('What it notifies is not written as the builder can show')
        expect(section().querySelector('table')).toBeNull()
        expect(line()).toBe('Not written as it can be shown')
    })

    it('says where the project’s channels cannot be read', async () => {
        await open(document_(undefined, { channels: 'ops' }))

        expect(said()).toContain('The project’s channels are not written as the builder can show')
        expect(section().querySelector('table')).toBeNull()
    })

    it('shows a channel the project has not, which unticking takes away', async () => {
        await open(document_([entry([STARTED], ['gone'])]))

        expect(rows()).toEqual(['Releases', 'ops', 'missing: gone'])
        expect(ticked()).toEqual(['missing: gone: Starts'])
        expect(said()).toContain('gone')
        await press('Check')

        await click('missing: gone: Starts')
        expect(saved()).toBeUndefined()
    })

    // A row that went with its last tick would take the keyboard with it, and the way back.
    it('keeps a channel the project has not in view once unticked, to be ticked again', async () => {
        await open(document_([entry([STARTED], ['gone'])]))

        await click('missing: gone: Starts')
        expect(rows()).toContain('missing: gone')
        expect(box('missing: gone: Starts').checked).toBe(false)

        await click('missing: gone: Starts')
        expect(saved()).toEqual([entry([STARTED], ['gone'])])
    })

    // Two entries at once cannot be put together box by box (`whole`, draft-merge).
    it('says so where someone else changed what it notifies, and takes theirs', async () => {
        published(document_())
        await open(document_([entry([STARTED, FINISHED], ['releases', 'ops'])]))
        server.draft = draftAt(2, document_([entry([STARTED], ['releases', 'ops'])]))

        await click('Releases: Ends')
        expect(document.body.textContent).toContain(
            'Someone else changed actions[deploy].notify too. Yours was kept.'
        )

        await press('Use theirs')
        await settle()
        expect(ticked()).toEqual(['Releases: Starts', 'ops: Starts'])
    })

    it('has no row for a channel that only the published action names, as after a rename', async () => {
        published(document_([entry([STARTED], ['old-name'])]))
        await open(document_([entry([STARTED], ['releases'])]))

        expect(rows()).toEqual(['Releases', 'ops'])
    })

    it('keeps no row for what someone else took out of what it notifies', async () => {
        await open(document_([entry([STARTED], ['gone'])]))
        server.draft = draftAt(2, document_([entry([STARTED], ['releases'])]))
        await refetchDraft()

        expect(rows()).toEqual(['Releases', 'ops'])
    })

    it('keeps no row for the old id of a channel someone else renamed', async () => {
        await open(document_([entry([STARTED], ['ops'])]))
        // Unticked here, of a channel there is.
        await click('ops: Starts')

        const renamed = [channel('releases', 'Releases'), channel('news')]
        server.draft = draftAt(5, document_([entry([STARTED], ['news'])], { channels: renamed }))
        await refetchDraft()

        expect(rows()).toEqual(['Releases', 'news'])
    })

    it('takes an unticked missing row away when the draft is discarded', async () => {
        published(document_())
        vi.stubGlobal('confirm', () => true)
        await open(document_([entry([STARTED], ['gone'])]))

        await click('missing: gone: Starts')
        expect(rows()).toContain('missing: gone')

        await press('Discard')
        expect(rows()).toEqual(['Releases', 'ops'])
    })

    it('takes an unticked missing row away when someone else’s draft comes in', async () => {
        await open(document_([entry([STARTED], ['gone'])]))
        await click('missing: gone: Starts')
        expect(rows()).toContain('missing: gone')

        server.draft = draftAt(5, document_([entry([FINISHED], ['releases'])]))
        await refetchDraft()

        expect(rows()).toEqual(['Releases', 'ops'])
    })

    it('gives the name of a channel room to break, however long it is', async () => {
        await open()

        expect([...section().querySelectorAll('tbody th > .ledger__free')]).toHaveLength(2)
    })

    it('ties what a check finds wrong to the table it is of', async () => {
        await open(document_([entry([STARTED], ['gone'])]))

        const by = box('Releases: Starts').closest('fieldset')?.getAttribute('aria-describedby') ?? ''
        const words = by.split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
        expect(words.join(' ')).toContain('gone')
    })

    it('says once what a check finds wrong', async () => {
        await open(document_([entry([STARTED], ['gone'])]))

        const faults = [...section().querySelectorAll('p.fault')]
        expect(faults.filter((each) => !each.closest('.phone-only'))).toHaveLength(1)
    })

    // A phone shows what a check finds in a list of its own, and the form's fields not at all.
    it('says once, wide or narrow, what a check finds wrong in what is no list', async () => {
        await open(document_('ops'))

        const faults = [...section().querySelectorAll('p.fault')]
        expect(faults.filter((each) => !each.closest('.phone-only'))).toHaveLength(1)
        expect(faults.filter((each) => !each.closest('.edits'))).toHaveLength(1)
    })

    it('says where channels are added to a project that has none', async () => {
        await open(document_(undefined, { channels: [] }))

        expect(said()).toContain('The project has no channel yet')
        expect(section().querySelector('a')?.getAttribute('href')).toBe('/projects/web')
        expect(section().querySelector('table')).toBeNull()
    })

    it('tells a viewer that there is no channel, and not to add one', async () => {
        server.permissions = []
        const document = document_(undefined, { channels: [] })
        published(document)
        await open(document)

        expect(said()).toContain('The project has no channel yet.')
        expect(said()).not.toContain('add one')
    })

    it('is read and not changed by who may not edit', async () => {
        server.permissions = []
        const document = document_([entry([FINISHED], ['ops'])])
        published(document)
        await open(document)

        expect(ticked()).toEqual(['ops: Ends'])
        expect(box('ops: Ends').closest('fieldset:disabled')).not.toBeNull()
    })
})
