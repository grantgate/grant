// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// How the end of a run of an action becomes known, and what its card then says, on the action's page.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import {
    draftAt,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const action = (over: Record<string, unknown> = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'github.workflow_dispatch', config: { workflow: 'deploy.yml' } },
    ...over
})
const document_ = (own: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
    ...starter,
    environments: [{ id: 'production', name: 'Production', color: 'orange' }],
    actions: [action(own)],
    ...over
})
const running = (kind: string) => ({ executor: { kind, config: {} } })

const open = async (document: unknown = document_()) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/actions/deploy?section=result')
    await settle()
}
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}

const section = () => document.getElementById('section-result') as HTMLElement
const said = () => section().textContent ?? ''
const radios = () => [...section().querySelectorAll<HTMLInputElement>('input[type="radio"]')]
const choices = () => radios().map((radio) => radio.closest('label')?.textContent)
const radio = (words: string) => {
    const found = radios().find((each) => each.closest('label')?.textContent === words)
    if (!found) throw new Error(`No choice "${words}" in: ${said()}`)
    return found
}
const click = async (node: HTMLElement) => {
    await act(async () => node.click())
    await settle()
}
const box = (words: string) => {
    const label = [...section().querySelectorAll('label')].find((each) => each.textContent === words)
    if (!label) throw new Error(`No box "${words}" in: ${said()}`)
    return document.getElementById(label.htmlFor) as HTMLInputElement
}
/** What describes a box: its help and what is wrong with it. */
const about = (words: string) =>
    (box(words).getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ')
const later = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
    await settle()
}
const write = async (words: string, value: string) => {
    await type(box(words), value)
    await later()
}
const saved = () => {
    const body = sent('PUT', '/draft').at(-1)?.body as
        | { document: { actions: Array<{ result?: unknown }> } }
        | undefined
    if (!body) throw new Error('Nothing was saved')

    return body.document.actions[0]?.result
}
const faults = () => [...section().querySelectorAll('p.fault')].filter((each) => !each.closest('.phone-only'))

describe('how the end of a run becomes known', () => {
    it.each([
        [
            'github.workflow_dispatch',
            ['From the provider', 'Reported back by a callback', 'Said by a person', 'Not followed']
        ],
        ['http.request', ['Reported back by a callback', 'Said by a person', 'Not followed']],
        ['manual.checklist', ['Said by a person']],
        ['grant.internal', ['Not followed']]
    ])('offers only what %s can do, the first of them holding', async (kind, ways) => {
        await open(document_(running(kind)))

        expect(choices()).toEqual(ways)
        expect(radios().map((each) => each.checked)).toEqual(ways.map((_, at) => at === 0))
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('says of each way how Grant learns of the end', async () => {
        await open()

        expect(said()).toContain('Grant asks the provider until the run ends there')
        expect(said()).toContain('The job tells Grant how it ended')
        expect(said()).toContain('its success there does not')
        expect(said()).toContain('Someone says on the run how it ended')
        expect(said()).toContain('counts as succeeded as soon as it is taken')
        // There is no such job to point to yet, for a kind of any provider.
        expect(said()).not.toContain('grant-action')
        expect(said()).toContain('The provider is not asked.')
    })

    it('says nothing of a provider’s word where the kind cannot be asked', async () => {
        await open(document_(running('http.request')))

        expect(said()).toContain('The job tells Grant how it ended')
        expect(said()).not.toContain('its success there does not')
        expect(said()).toContain('Someone says on the run how it ended.')
        expect(said()).not.toContain('The provider is not asked')
    })

    // The first is not written, so it is another once what the action runs is.
    it('says of a way not chosen that it follows what the action runs', async () => {
        const follows = 'None is written, so the first way of what it runs holds, also once that changes.'
        await open()
        expect(said()).toContain(follows)

        await click(radio('Said by a person'))

        expect(said()).not.toContain(follows)
    })

    it('writes the choice, and takes out what is the first way', async () => {
        published(document_())
        await open()

        await click(radio('Said by a person'))
        expect(saved()).toEqual({ mode: 'manual' })

        await click(radio('From the provider'))
        expect(saved()).toBeUndefined()
    })

    it('leaves it written where it is published written', async () => {
        const own = { result: { mode: 'provider_status' } }
        published(document_(own))
        await open(document_(own))

        await click(radio('Not followed'))
        await click(radio('From the provider'))

        expect(saved()).toEqual({ mode: 'provider_status' })
    })

    it('shows a way the kind cannot do as written, says it once, and is mended by choosing', async () => {
        await open(document_({ ...running('http.request'), result: { mode: 'provider_status' } }))

        expect(radios().some((each) => each.checked)).toBe(false)
        expect(said()).toContain(
            'Set to From the provider, which this executor cannot do. Choose one of these.'
        )
        expect(faults()).toHaveLength(1)

        await click(radio('Reported back by a callback'))
        expect(saved()).toBeUndefined()
    })

    it('shows a way no kind has as written', async () => {
        await open(document_({ result: { mode: 'magic' } }))

        expect(said()).toContain('Written as "magic", which is none of these.')
    })

    it('asks for what it runs first where that is not said', async () => {
        await open(document_({ executor: undefined }))

        expect(radios()).toEqual([])
        expect(said()).toContain('Say what it runs, under Executor, to choose how its end is known.')
    })

    it.each([
        [undefined, ''],
        ['manual', ' Written: Said by a person.'],
        ['magic', ' Written: "magic".']
    ])('tells a kind it does not know from none, with the way written: %s', async (mode, written) => {
        await open(document_({ ...running('a.kind.to.come'), result: { mode } }))

        expect(radios()).toEqual([])
        expect(said()).toContain(
            `Grant does not know the kind “a.kind.to.come”, so no way can be chosen here.${written}`
        )
        expect(said()).not.toContain('Say what it runs')
    })

    it('shows a way that is written before it is said what runs', async () => {
        await open(document_({ executor: undefined, result: { mode: 'callback' } }))

        expect(said()).toContain(
            'Say what it runs, under Executor, to choose how its end is known. Written: Reported back by a callback.'
        )
    })

    it.each([[{ executor: undefined }], [running('a.kind.to.come')]])(
        'says what the time holds by the way written, where none can be offered: %j',
        async (own) => {
            await open(document_({ ...own, result: { mode: 'fire_and_forget' } }))

            expect(about('Give up waiting after')).toContain('A run that is not followed is done once')
        }
    )
})

describe('a result that is no result', () => {
    it('is said once, wide or narrow, with what a check finds wrong', async () => {
        await open(document_({ result: 'done' }))

        const all = [...section().querySelectorAll('p.fault')]
        expect(faults()).toHaveLength(1)
        expect(all.filter((each) => !each.closest('.edits'))).toHaveLength(1)
    })
})

describe('how long it is waited for', () => {
    it('says the time that holds, and writes and takes out another', async () => {
        await open()
        expect(box('Give up waiting after').value).toBe('')
        expect(box('Give up waiting after').placeholder).toBe('2h')
        expect(about('Give up waiting after')).toContain('Left empty: 2h.')

        await write('Give up waiting after', '45m')
        expect(saved()).toEqual({ timeout: '45m' })

        await write('Give up waiting after', '')
        expect(saved()).toBeUndefined()
    })

    it('says at the box what is wrong with a time', async () => {
        await open(document_({ result: { timeout: '30s' } }))

        expect(box('Give up waiting after').getAttribute('aria-invalid')).toBe('true')
        expect(about('Give up waiting after')).toContain('between 1m and 7d')
        expect(faults()).toHaveLength(1)
    })

    // The run is queued, with its lock, while it is not known whether the send was taken.
    it('says what the time still holds for a run that is not followed', async () => {
        await open(document_({ result: { mode: 'fire_and_forget' } }))

        const words = about('Give up waiting after')
        expect(words).toContain(
            'A send that may or may not have been taken is held, with its lock, for at most this long'
        )
        expect(words).toContain('from 1m to 7d')
        expect(words).toContain('Left empty: 2h.')
        expect(words).not.toContain('Not used')
    })

    it('shows what is no text as written', async () => {
        await open(document_({ result: { timeout: 30 } }))

        expect(box('Give up waiting after').value).toBe('30')
    })

    // An empty box would read as none written, and emptying it again changes nothing.
    it('shows an empty text as it is written, to be taken out', async () => {
        await open(document_({ result: { timeout: '' } }))
        expect(box('Give up waiting after').value).toBe('""')
        expect(section().querySelector('.fold__line')?.textContent).toContain('up to ""')

        await write('Give up waiting after', '')
        expect(saved()).toBeUndefined()
    })
})

const TITLES = [
    ['Title when it succeeds', 'succeeded', 'succeeded'],
    ['Title when it fails', 'failed', 'failed'],
    ['Title when it is cancelled', 'cancelled', 'cancelled'],
    ['Title when it times out', 'timedOut', 'timed out']
] as const

describe('what its card says of the end', () => {
    it.each(TITLES)('says what “%s” is where it is left empty, and writes it', async (words, key, how) => {
        published(document_())
        await open()
        expect(box(words).value).toBe('')
        expect(about(words)).toContain(`Left empty: “Deploy ${how}”.`)

        await write(words, 'Done: {{ release.tag }}')
        expect(saved()).toEqual({ titles: { [key]: 'Done: {{ release.tag }}' } })

        await write(words, '')
        expect(saved()).toBeUndefined()
    })

    it('says the default in each language of the project’s channels', async () => {
        const channel = { kind: 'google_chat', target: 'spaces/x' }
        const channels = [
            { ...channel, id: 'ops', locale: 'th' },
            { ...channel, id: 'ship' },
            { ...channel, id: 'more', locale: 'th' }
        ]

        await open(document_({}, { channels }))

        expect(about('Title when it succeeds')).toContain(
            'Left empty: “Deploy สำเร็จ” or “Deploy succeeded”, by the channel’s language.'
        )
    })

    it('says where a title and the note are cut, and what the default card puts after a title', async () => {
        await open()

        expect(said()).toContain('A title is cut at 150 characters.')
        expect(said()).toContain('The default card puts the release’s tag after it.')
        expect(about('Note on its card')).toContain('cut at 500 characters')
        // A finished run's own report fills no card: only the older release route's words do.
        expect(said()).not.toContain('reports itself')
    })

    it('shows what a check finds in a title or note at its box', async () => {
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                {
                    code: 'CFG-717',
                    severity: 'warning',
                    path: 'actions[deploy].result.titles.succeeded',
                    pointer: ['actions', 0, 'result', 'titles', 'succeeded'],
                    message: 'There is no `release.tga` in a result text.'
                },
                {
                    code: 'CFG-717',
                    severity: 'warning',
                    path: 'actions[deploy].result.note',
                    pointer: ['actions', 0, 'result', 'note'],
                    message: 'A result text cannot read `inputs.ticket`.'
                }
            ]
        }
        await open()
        const press = [...document.querySelectorAll('button')].find((each) => each.textContent === 'Check')
        await click(press as HTMLElement)

        expect(about('Title when it succeeds')).toContain('There is no release.tga in a result text.')
        expect(about('Note on its card')).toContain('A result text cannot read inputs.ticket.')
    })

    it('has a box of one line for each title, and more for the note', async () => {
        await open()

        for (const [words] of TITLES) expect(box(words).getAttribute('rows')).toBe('1')
        expect(box('Note on its card').getAttribute('rows')).toBe('2')
    })

    // The check says of a key that no title has that it cannot be there: no box here is it.
    it.each(['timed_out', 'constructor'])('lists what is wrong with the title key %s', async (key) => {
        await open(document_({ result: { titles: { [key]: 'Late' } } }))

        expect(faults()).toHaveLength(1)
        expect(faults()[0]?.textContent).toContain(key)
    })

    it('turns a line break put into a title into a space, the cursor staying where it is', async () => {
        await open()
        const title = box('Title when it succeeds') as unknown as HTMLTextAreaElement
        await act(async () => {
            const own = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
            own?.set?.call(title, 'Shipped\nto users today')
            title.setSelectionRange(8, 8)
            title.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await later()

        expect(title.value).toBe('Shipped to users today')
        expect(title.selectionStart).toBe(8)
        expect(saved()).toEqual({ titles: { succeeded: 'Shipped to users today' } })
    })

    it('keeps a line break in the note, and shows every line of a title written with one', async () => {
        await open(document_({ result: { titles: { succeeded: 'Shipped\nto users' } } }))
        expect(box('Title when it succeeds').getAttribute('rows')).toBe('2')

        await write('Note on its card', 'Check it.\nThen tell us.')
        expect(box('Note on its card').value).toBe('Check it.\nThen tell us.')
    })

    it('takes out one title and leaves the rest of the result', async () => {
        published(document_())
        await open(document_({ result: { timeout: '1h', titles: { succeeded: 'Done', failed: 'Broke' } } }))

        await write('Title when it succeeds', '')
        expect(saved()).toEqual({ timeout: '1h', titles: { failed: 'Broke' } })

        await write('Title when it fails', '')
        expect(saved()).toEqual({ timeout: '1h' })
    })

    it('keeps what is published empty', async () => {
        const own = { result: { titles: {} } }
        published(document_(own))
        await open(document_({ result: { titles: { succeeded: 'Done' } } }))

        await write('Title when it succeeds', '')

        expect(saved()).toEqual({ titles: {} })
    })

    it('writes the note, and takes it out or leaves a null that is published', async () => {
        published(document_())
        await open()
        expect(about('Note on its card')).toContain('Left empty: none.')

        await write('Note on its card', 'Check the smoke test')
        expect(saved()).toEqual({ note: 'Check the smoke test' })

        await write('Note on its card', '')
        expect(saved()).toBeUndefined()
    })

    it('empties a note to the null it is published with', async () => {
        published(document_({ result: { note: null } }))
        await open(document_({ result: { note: 'Check' } }))

        await write('Note on its card', '')

        expect(saved()).toEqual({ note: null })
    })

    it('offers the names a result text can use, and no input', async () => {
        await open(document_({ inputs: [{ key: 'ticket', type: 'text' }] }))
        const offered = [...section().querySelectorAll('.names button')].map((each) => each.textContent)

        expect(offered).toContain('release.tag')
        expect(offered).toContain('actor.name')
        expect(offered).toContain('run.durationSeconds')
        expect(offered).not.toContain('run.attempt')
        expect(offered.filter((name) => name?.startsWith('inputs'))).toEqual([])
    })

    it('shows a title that is no text as written, with what is wrong', async () => {
        await open(document_({ result: { titles: { succeeded: 3 } } }))

        expect(box('Title when it succeeds').value).toBe('3')
        expect(box('Title when it succeeds').getAttribute('aria-invalid')).toBe('true')
    })

    it.each([
        [
            'result',
            { result: 'done' },
            'The result is not written as the builder can show. It is left as it is: change it in'
        ],
        [
            'titles',
            { result: { titles: 'done' } },
            'The titles are not written as the builder can show. They are left as they are: change them in'
        ]
    ])('leaves a %s that cannot be shown as it is, and says it once', async (_, own, words) => {
        await open(document_(own))

        expect(said()).toContain(words)
        expect(faults()).toHaveLength(1)
    })
})

describe('the result on the page', () => {
    it('is read and not changed by who may not edit', async () => {
        server.permissions = []
        const document = document_({ result: { mode: 'manual', titles: { failed: 'Broke' } } })
        published(document)
        await open(document)

        expect(radio('Said by a person').checked).toBe(true)
        expect(radio('Said by a person').closest('fieldset:disabled')).not.toBeNull()
        expect(box('Title when it fails').value).toBe('Broke')
        expect(box('Title when it fails').disabled).toBe(true)
        expect(section().querySelector('.names')).toBeNull()
    })
})
