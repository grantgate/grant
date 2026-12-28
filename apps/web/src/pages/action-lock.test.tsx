// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What runs of an action hold back, and whether it can be run again, on its page.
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
const action = (id: string, label: string, over: Record<string, unknown> = {}) => ({
    id,
    label,
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: {} },
    ...over
})
const document_ = (own: Record<string, unknown> = {}, ...others: object[]) => ({
    ...starter,
    environments: [{ id: 'production', name: 'Production', color: 'orange' }],
    actions: [action('deploy', 'Deploy', own), ...others]
})

const open = async (document: unknown = document_()) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/actions/deploy?section=lock')
    await settle()
}
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}

const section = () => document.getElementById('section-lock') as HTMLElement
const radio = (words: string) => {
    const label = [...section().querySelectorAll('label')].find((each) => each.textContent === words)
    if (!label) throw new Error(`No choice "${words}" in: ${section().textContent}`)
    return label.querySelector('input') as HTMLInputElement
}
const click = async (node: HTMLElement) => {
    await act(async () => node.click())
    await settle()
}
const group = () => {
    const label = [...section().querySelectorAll('label')].find((each) => each.textContent === 'Lock group')
    return document.getElementById(label?.htmlFor ?? '') as HTMLInputElement
}
const later = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
    await settle()
}
const saved = () => {
    const body = sent('PUT', '/draft').at(-1)?.body as
        | { document: { actions: Array<{ lock?: unknown; rerun?: unknown }> } }
        | undefined
    if (!body) throw new Error('Nothing was saved')
    const [first] = body.document.actions

    return { lock: first?.lock, rerun: first?.rerun }
}

describe('what runs may go on at once', () => {
    // An empty box would read as no group, and emptying it again changes nothing.
    it('shows a group written as an empty text, to be taken out', async () => {
        await open(document_({ lock: { group: '' } }))
        expect(group().value).toBe('""')

        await type(group(), '')
        await later()
        expect(saved().lock).toBeUndefined()
    })

    it('shows the lock that holds where nothing is written, each choice saying what it lets by', async () => {
        await open()

        expect(radio('One at a time per release and environment').checked).toBe(true)
        expect(section().textContent).toContain(
            'this action, or another in its group, cannot run for the same release, in any environment.'
        )
        expect(section().textContent).toContain(
            'this action, or another in its group, cannot run for the same release in the same environment;'
        )
        expect(section().textContent).toContain('nothing else that holds a lock runs there')
        expect(section().textContent).toContain('any number can run at once')
        expect(section().textContent).toContain('“Running it again” below still says when')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('writes the choice, and nothing again for the one that holds by itself', async () => {
        published(document_())
        await open()

        await click(radio('One at a time per environment'))
        expect(saved().lock).toEqual({ scope: 'environment' })

        await click(radio('One at a time per release and environment'))
        expect(saved().lock).toBeUndefined()
    })

    it('leaves the choice written where it is published written', async () => {
        const own = { lock: { scope: 'release_environment' } }
        published(document_(own))
        await open(document_(own))

        await click(radio('No lock'))
        await click(radio('One at a time per release and environment'))

        expect(saved().lock).toEqual({ scope: 'release_environment' })
    })

    it('says at the choice what a check finds wrong with it', async () => {
        await open(document_({ availability: { releaseTypes: ['release'] }, lock: { scope: 'environment' } }))

        const choices = radio('No lock').closest('.control') as HTMLElement
        expect(choices.textContent).toContain('needs at least one environment')
    })

    it('shows what is written and is none of the choices', async () => {
        await open(document_({ lock: { scope: 'tenant' } }))

        expect(section().querySelector('input[type="radio"]:checked[name$="scope"]')).toBeNull()
        expect(section().textContent).toContain('Written as "tenant", which is none of these.')
    })
})

describe('the group an action locks with', () => {
    const shipping = action('ship', 'Ship', { lock: { group: 'web-live' } })
    const rolling = action('back', 'Roll back', { lock: { group: 'web-live' } })
    const alone = action('note', 'Note', { lock: { scope: 'none', group: 'web-live' } })

    it('suggests the groups of the project, and says who shares the one written', async () => {
        await open(document_({}, shipping, rolling, alone))
        const offered = () =>
            [...(document.getElementById(group().getAttribute('list') ?? '')?.children ?? [])].map(
                (each) => (each as HTMLOptionElement).value
            )
        expect(offered()).toEqual(['web-live'])

        await type(group(), 'web-live')
        await later()

        expect(saved().lock).toEqual({ group: 'web-live' })
        // One with no lock shares nothing.
        expect(section().textContent).toContain('Shares its lock with: Ship and Roll back.')
    })

    it('says that a group no other has is its own, and takes an emptied one out', async () => {
        published(document_())
        await open(document_({ lock: { group: 'mine' } }))
        expect(section().textContent).toContain('No other action is in this group.')

        await type(group(), '')
        await later()

        expect(saved().lock).toBeUndefined()
    })

    it('takes an emptied lock out where the published one has something in it', async () => {
        const own = { lock: { group: 'mine' } }
        published(document_(own))
        await open(document_(own))

        await type(group(), '')
        await later()

        expect(saved().lock).toBeUndefined()
    })

    it('keeps an empty lock where the published one is empty', async () => {
        published(document_({ lock: {} }))
        await open(document_({ lock: { group: 'mine' } }))

        await type(group(), '')
        await later()

        expect(saved().lock).toEqual({})
    })

    it('names an action that has neither label nor id', async () => {
        const { id, label, ...nameless } = action('', '', { lock: { group: 'web-live' } })

        await open(document_({ lock: { group: 'web-live' } }, nameless))

        expect(section().textContent).toContain('Shares its lock with: an action without a name.')
    })

    it.each(['One at a time per environment', 'No lock'])('says that “%s” uses no group', async (choice) => {
        await open(document_({ lock: { group: 'web-live' } }, shipping))

        await click(radio(choice))

        expect(section().textContent).toContain('Not used with this lock.')
        expect(section().textContent).not.toContain('Shares its lock with')
    })

    const own = { lock: { group: 'web-live', scope: 'release' } }

    // The check says it of the later of the two; the earlier one is told here.
    it('says on the earlier of two that a group locks in one way only', async () => {
        await open(document_(own, shipping))

        expect(group().closest('.control')?.textContent).toContain(
            'This action locks in another way than Ship: actions in one group have to lock in the same way.'
        )
        expect(section().textContent).not.toContain('Shares its lock with')
        expect(section().textContent).not.toContain('counts as a group')
    })

    // The check takes an action without a group for one of a group named as its id.
    const counts = 'An action without a group counts as a group named by its id.'

    it.each([
        [
            'another’s group is named as this action is',
            {},
            action('ship', 'Ship', { lock: { group: 'deploy', scope: 'release' } })
        ],
        [
            'this group is named as another action is',
            { lock: { group: 'ship', scope: 'release' } },
            action('ship', 'Ship')
        ]
    ])('says of a mismatch where %s', async (_, own, other) => {
        await open(document_(own, other))

        const said = group().closest('.control')?.textContent
        expect(said).toContain('This action locks in another way than Ship:')
        expect(said).toContain(counts)
    })

    // What runs take is keyed apart for a group and for an action's id, so neither shares with the other.
    it('counts no one as sharing by an id alone', async () => {
        await open(document_({}, action('ship', 'Ship', { lock: { group: 'deploy' } })))

        expect(section().textContent).not.toContain('Shares its lock with')
        expect(section().textContent).not.toContain('locks in another way')
    })

    it('leaves it to the check on the later one', async () => {
        await open({ ...document_(), actions: [shipping, action('deploy', 'Deploy', own)] })
        const said = group().closest('.control')?.textContent ?? ''

        expect(said).toContain('must share the same scope')
        expect(said).not.toContain('locks in another way')
    })
})

describe('running an action again', () => {
    it('shows what holds, writes the choice, and takes the default out', async () => {
        published(document_())
        await open()
        expect(radio('Only after a failure').checked).toBe(true)

        await click(radio('Any number of times'))
        expect(saved().rerun).toBe('always')

        await click(radio('Only after a failure'))
        expect(saved().rerun).toBeUndefined()
    })

    it('says of each choice when a run is refused', async () => {
        await open()

        expect(section().textContent).toContain(
            'Not while one is under way, nor once the last one succeeded.'
        )
        expect(section().textContent).toContain(
            'Not once any run of this action has succeeded for the release there.'
        )
        expect(section().textContent).toContain('A release announced again with changes is judged afresh.')
    })
})

describe('a null that is written', () => {
    it('is no default: it is shown as written, and choosing mends it', async () => {
        await open(document_({ lock: { scope: null }, rerun: null }))
        expect(section().querySelector('.fold__line')?.textContent).toBe('Null')
        expect(section().querySelectorAll('input[type="radio"]:checked')).toHaveLength(0)
        expect(section().textContent?.split('Written as null, which is none of these.')).toHaveLength(3)

        await click(radio('One at a time per release and environment'))
        await click(radio('Only after a failure'))

        expect(saved()).toEqual({ lock: undefined, rerun: undefined })
    })
})

describe('the lock on the page', () => {
    it('is read and not changed by who may not edit', async () => {
        server.permissions = []
        const document = document_({ lock: { group: 'web-live' } })
        published(document)
        await open(document)

        expect(radio('No lock').closest('fieldset:disabled')).not.toBeNull()
        expect(group().value).toBe('web-live')
    })

    it('leaves a lock that is not written as it can be shown, and says so', async () => {
        await open(document_({ lock: 'tight' }))

        expect(section().textContent).toContain('The lock is not written as the builder can show')
        // Running again is beside the lock, and is still set here.
        expect(radio('Only after a failure').checked).toBe(true)
        const faults = [...section().querySelectorAll('p.fault')]
        expect(faults.filter((each) => !each.closest('.phone-only'))).toHaveLength(1)
        expect(section().querySelector('.fold__line')?.textContent).toBe('Not written as it can be shown')
    })
})
