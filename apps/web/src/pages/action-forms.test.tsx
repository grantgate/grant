// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// Basics and Availability on the page of an action: what each field writes into the draft.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import {
    draftAt,
    refetchDraft,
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
const environments = [
    { id: 'dev', name: 'Development', color: 'cyan' },
    { id: 'production', name: 'Production', color: 'orange', protected: true }
]
const base = { ...starter, environments }
const action = (id: string, label: string, over: Record<string, unknown> = {}) => ({
    id,
    label,
    availability: { releaseTypes: ['release'], environments: ['dev'] },
    executor: { kind: 'manual.checklist', config: {} },
    ...over
})
const deploy = action('deploy', 'Deploy')
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
const open = async (document: unknown = { ...base, actions: [deploy] }, at = 'deploy') => {
    server.draft = draftAt(1, document)
    const router = await render(`/projects/web/configure/actions/${at}?section=basics`)
    await settle()
    await openFold('availability')
    return router
}

const fold = (name: string) => document.getElementById(`section-${name}`) as HTMLDetailsElement
const openFold = async (name: string) => {
    await act(async () => {
        fold(name).querySelector('summary')?.click()
    })
    await settle()
}
const labelled = (words: string) => {
    const label = [...document.querySelectorAll('label')].find((each) => each.textContent === words)
    if (!label) throw new Error(`No field "${words}" in: ${document.body.textContent}`)

    // A box or a field: by the label around it, or by what the label names.
    return (label.querySelector('input') ?? document.getElementById(label.htmlFor)) as HTMLInputElement
}
const tick = async (words: string) => {
    await act(async () => labelled(words).click())
    await settle()
}
const leave = async (field: HTMLElement) => {
    await act(async () => {
        field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    await settle()
}
const write = async (words: string, value: string) => {
    await type(labelled(words), value)
    await leave(labelled(words))
}
const stopTyping = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
    await settle()
}
const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { actions: Record<string, unknown>[] } } | undefined)
        ?.document.actions[0]

describe('the basics of an action', () => {
    it('writes the label as it is typed, and shows it at once', async () => {
        await open()

        await type(labelled('What the button says'), 'Ship it')

        expect(document.querySelector('h1')?.textContent).toBe('Ship it')
        await stopTyping()
        expect(saved()).toMatchObject({ id: 'deploy', label: 'Ship it' })
    })

    it('writes the description and the style', async () => {
        await open()

        await type(labelled('Description'), 'Sends it out')
        await tick('Danger')
        await stopTyping()

        expect(saved()).toMatchObject({ description: 'Sends it out', style: 'danger' })
    })

    it('renames an action nothing names once the field is left, and the address follows', async () => {
        const router = await open()

        await write('ID', 'ship')

        expect(saved()).toMatchObject({ id: 'ship', label: 'Deploy' })
        expect(router.state.location.pathname).toBe('/projects/web/configure/actions/ship')
        expect(document.querySelector('h1')?.textContent).toBe('Deploy')
    })

    it('refuses an id that is no id, is reserved, or is another action’s or once was', async () => {
        published({ ...base, actions: [action('gone', 'Gone')] })
        await open({ ...base, actions: [deploy, action('other', 'Other')] })
        const refused = async (id: string) => {
            await write('ID', id)
            return fold('basics').querySelector('.fault')?.textContent
        }

        expect(await refused('Deploy Now')).toContain('lower-case letters')
        expect(await refused('all')).toContain('is reserved')
        expect(await refused('other')).toBe('Another action has this id.')
        expect(await refused('gone')).toContain('The published configuration has an action with this id.')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('says what is wrong with a field at it, and not in the list of the section too', async () => {
        await open({ ...base, actions: [{ ...deploy, label: '' }] })
        const label = labelled('What the button says')

        expect(label.closest('.control')?.textContent).toContain('Cannot be empty')
        expect(label.getAttribute('aria-invalid')).toBe('true')
        const messages = [...fold('basics').querySelectorAll('.fold__body p.fault')].filter(
            (each) => !each.closest('.control') && !each.closest('.phone-only')
        )
        expect(messages).toEqual([])
    })

    it('keeps the id of a published action, and says why', async () => {
        published({ ...base, actions: [deploy] })
        await open()

        expect(labelled('ID').readOnly).toBe(true)
        expect(fold('basics').textContent).toContain('Its runs go by this id, so it stays once published.')
    })

    it('keeps the id while something names it, and says what does', async () => {
        const rules = [{ id: 'patch', name: 'Patch', when: 'true', then: { recommend: 'deploy' } }]
        await open({ ...base, rules, actions: [deploy] })

        expect(labelled('ID').readOnly).toBe(true)
        expect(fold('basics').textContent).toContain('The rule Patch names it, so it stays while that does.')
    })

    it('keeps the id while the rules cannot be read for whether one names it', async () => {
        await open({ ...base, rules: [{ id: 'patch', then: 'deploy' }], actions: [deploy] })

        expect(labelled('ID').readOnly).toBe(true)
        expect(fold('basics').textContent).toContain(
            'The rules cannot all be read, so something there may name it, and it stays while that is so.'
        )
    })

    it('does not hold an id for a lock group of the same name, which shares nothing with it', async () => {
        const lock = { lock: { scope: 'release', group: 'deploy' } }
        await open({ ...base, actions: [deploy, action('build', 'Build', lock)] })

        expect(labelled('ID').readOnly).toBe(false)
    })

    it('shows the id the action has once it is held, not what was half typed', async () => {
        await open()
        await type(labelled('ID'), 'shi')

        const rules = [{ id: 'patch', name: 'Patch', when: 'true', then: { recommend: 'deploy' } }]
        server.draft = draftAt(2, { ...base, rules, actions: [deploy] })
        await refetchDraft()

        expect(labelled('ID').readOnly).toBe(true)
        expect(labelled('ID').value).toBe('deploy')
    })

    it('leaves no description where one that was not there is emptied', async () => {
        await open()

        await type(labelled('Description'), 'Sends')
        await stopTyping()
        await type(labelled('Description'), '')
        await stopTyping()

        expect(saved()).not.toHaveProperty('description')
    })

    it('leaves an empty description where the published action has an empty one', async () => {
        published({ ...base, actions: [{ ...deploy, description: '' }] })
        await open({ ...base, actions: [{ ...deploy, description: 'Sends' }] })

        await type(labelled('Description'), '')
        await stopTyping()

        expect(saved()).toMatchObject({ description: '' })
    })

    it('lets one of two with one id be renamed, whatever names the id, and stays on it', async () => {
        const rules = [{ id: 'patch', name: 'Patch', when: 'true', then: { recommend: 'deploy' } }]
        server.draft = draftAt(1, { ...base, rules, actions: [deploy, action('deploy', 'Deploy too')] })
        const router = await render('/projects/web/configure/actions')
        await settle()
        const second = [...document.querySelectorAll<HTMLElement>('.actrow h2 a')][1]
        await act(async () => second?.click())
        await settle()
        await openFold('basics')

        await write('ID', 'deploy-too')

        expect(document.querySelector('h1')?.textContent).toBe('Deploy too')
        expect(router.state.location.pathname).toBe('/projects/web/configure/actions/deploy-too')
    })
})

describe('where and when an action is there', () => {
    it('asks for at least one kind of release', async () => {
        await open()

        await tick('Release')

        expect(saved()?.availability).toMatchObject({ releaseTypes: [] })
        expect(fold('availability').textContent).toContain('Choose at least one kind of release.')
    })

    it('writes the places, and says what a protected one asks', async () => {
        await open()

        await tick('Production, protected')

        expect(saved()?.availability).toMatchObject({ environments: ['dev', 'production'] })
        expect(fold('availability').textContent).toContain(
            'On Production a run asks for a confirm, a passkey and 1 approval.'
        )
    })

    it('locks by the release once the last place is removed, and says so', async () => {
        await open()

        await tick('Development')

        expect(saved()).toMatchObject({ availability: { environments: [] }, lock: { scope: 'release' } })
        expect(fold('availability').textContent).toContain(
            'The lock was changed to one at a time per release'
        )
    })

    it('leaves a lock that needs no environment as it is', async () => {
        await open({ ...base, actions: [{ ...deploy, lock: { scope: 'none' } }] })

        await tick('Development')

        expect(saved()?.lock).toEqual({ scope: 'none' })
        expect(fold('availability').textContent).not.toContain('The lock was changed')
    })

    it('keeps a place that is not there until it is unticked', async () => {
        const lost = { availability: { releaseTypes: ['release'], environments: ['preview', 'dev'] } }
        await open({ ...base, actions: [{ ...deploy, ...lost }] })

        await tick('Production, protected')
        expect(saved()?.availability).toMatchObject({ environments: ['dev', 'production', 'preview'] })
        await tick('missing: preview')
        expect(saved()?.availability).toMatchObject({ environments: ['dev', 'production'] })
    })

    it('writes that an action deploys nothing only once that is said', async () => {
        const words = 'Deploys to its environments'
        await open()
        expect(labelled(words).checked).toBe(true)

        await tick(words)
        expect(saved()?.deploys).toBe(false)
        await tick(words)
        expect(saved()).not.toHaveProperty('deploys')
    })

    it('does not ask whether an action with no environment deploys', async () => {
        await open()

        await tick('Development')

        expect(fold('availability').textContent).not.toContain('Deploys to its environments')
    })

    it('writes the statuses of releases it is offered on, ready being the one it starts with', async () => {
        await open()
        expect(labelled('Ready').checked).toBe(true)

        await tick('Failed')

        expect(saved()?.availability).toMatchObject({ releaseStatuses: ['ready', 'failed'] })
    })

    it('writes the condition it is shown by, and none when that is emptied', async () => {
        const when = { releaseTypes: ['release'], environments: [], visibleWhen: "release.status == 'ready'" }
        await open({ ...base, actions: [{ ...deploy, availability: when }] })
        const field = () => labelled('Shown only when') as unknown as HTMLTextAreaElement
        expect(field().value).toBe("release.status == 'ready'")

        await type(field(), 'release.version.major > 1')
        await stopTyping()
        expect(saved()?.availability).toMatchObject({ visibleWhen: 'release.version.major > 1' })

        await type(field(), '')
        await stopTyping()
        expect(saved()?.availability).not.toHaveProperty('visibleWhen')
    })

    it.each([
        ['one by environment', { lock: { scope: 'environment' } }],
        ['the one of an action that writes none', {}]
    ])('puts back the lock it changed once a place is chosen again: %s', async (_, written) => {
        await open({ ...base, actions: [{ ...deploy, ...written }] })

        await tick('Development')
        expect(saved()?.lock).toEqual({ scope: 'release' })
        expect(fold('availability').textContent).toContain(
            'The lock was changed to one at a time per release'
        )

        await tick('Production, protected')
        expect(saved()?.availability).toMatchObject({ environments: ['production'] })
        expect(saved()?.lock).toEqual('lock' in written ? written.lock : undefined)
        expect(fold('availability').textContent).not.toContain('The lock was changed')
    })

    it('says nothing of what a run asks while none of its places exists', async () => {
        const lost = { availability: { releaseTypes: ['release'], environments: ['preview'] } }
        await open({ ...base, actions: [{ ...deploy, ...lost, guards: { confirm: 'dialog' } }] })

        expect(fold('availability').textContent).toContain(
            'What a run asks for is not known until its environments exist.'
        )
        expect(fold('availability').textContent).not.toContain('a run asks for a confirm')
        expect(fold('availability').textContent).not.toContain('A run asks for')
    })

    it.each([
        ['none', 'A run does not ask for an environment.'],
        ['environment', 'A run does not ask for an environment. The lock is by environment, so it needs one.']
    ])('says what having no place means under a lock of %s', async (scope, words) => {
        const nowhere = { availability: { releaseTypes: ['release'], environments: [] }, lock: { scope } }
        await open({ ...base, actions: [{ ...deploy, ...nowhere }] })

        expect(fold('availability').querySelector('[role="status"]')?.textContent).toBe(words)
    })

    it('lists what a field says itself only where the form is left out', async () => {
        // A status that is none, which no box of the form stands for.
        const odd = { releaseTypes: ['release'], environments: ['dev'], releaseStatuses: ['gone'] }
        await open({ ...base, actions: [{ ...deploy, availability: odd }] })

        await tick('Release')

        // Each message of the section, and whether it is one for the narrow screen alone.
        const messages = [...fold('availability').querySelectorAll('.fold__body p.fault')]
        const said = (words: string) =>
            messages
                .filter((each) => each.textContent?.includes(words))
                .map((each) => each.closest('.phone-only') !== null)
        expect(said('Cannot be empty')).toEqual([true])
        expect(said('Expected one of')).toEqual([false])
    })

    it('changes nothing for someone who may only look', async () => {
        server.permissions = []
        published({ ...base, actions: [deploy] })
        await render('/projects/web/configure/actions/deploy?section=basics')
        await settle()
        await openFold('availability')

        const sets = [...document.querySelectorAll<HTMLFieldSetElement>('.fold fieldset.actform')]
        expect(sets.length).toBeGreaterThan(0)
        expect(sets.every((each) => each.disabled)).toBe(true)
    })
})

describe('the list of actions', () => {
    it('says what the forms show and what is changed in the JSON', async () => {
        server.draft = draftAt(1, { ...base, actions: [deploy] })
        await render('/projects/web/configure/actions')
        await settle()

        const paragraph = [...document.querySelectorAll('p.soft')].find((each) =>
            each.textContent?.includes('The guards forms show')
        )
        expect(paragraph?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
            'The guards forms show named groups and let them be removed; adding a group is still done in the JSON of the configuration. An action’s icon, an input’s section, its filter or choices loaded from a URL, and executor settings its connector does not describe are changed there too.'
        )
        expect(paragraph?.querySelector('a')?.getAttribute('href')).toBe('/projects/web')
        expect(paragraph?.querySelector('a')?.textContent).toBe('in the JSON of the configuration')
    })
})
