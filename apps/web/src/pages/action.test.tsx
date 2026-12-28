// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The page of one action (04 §10), against a scripted server.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { draftAt, render, scriptedPages, server, settle } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const guarded = { ...starter, environments: [{ ...starter.environments[0], protected: true }] }
const action = (id: string, label: string, over: Record<string, unknown> = {}) => ({
    id,
    label,
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: { workflow: `${id}.yml` } },
    ...over
})
const deploy = action('deploy', 'Deploy', { order: 0 })
const kinds = [
    {
        kind: 'manual.checklist',
        name: 'Test workflow',
        settings: [{ key: 'workflow', label: 'Workflow', help: '', type: 'text' as const, required: true }]
    }
]
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
const open = async (address = '/projects/web/configure/actions/deploy', actions: unknown[] = [deploy]) => {
    server.localExecutors = kinds
    server.draft = draftAt(1, { ...guarded, actions })
    const router = await render(address)
    await settle()
    return router
}

const text = () => document.body.textContent ?? ''
const sentence = () => document.querySelector('.sentence')
const fold = (name: string) => document.getElementById(`section-${name}`) as HTMLDetailsElement
const nav = () => [...document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Sections"] button')]
const click = async (target: Element | null | undefined) => {
    if (!target) throw new Error(`Nothing to press in: ${text()}`)
    await act(async () => (target as HTMLElement).click())
    await settle()
}
const part = (words: string) =>
    [...(sentence()?.querySelectorAll('a') ?? [])].find((each) => each.textContent?.startsWith(words))

describe('the page of an action', () => {
    it('says what it does in a sentence, and has its ten sections in the menu and on the page', async () => {
        await open()

        expect(document.querySelector('h1')?.textContent).toBe('Deploy')
        expect(sentence()?.textContent).toBe(
            'When a Deployer or Project admin presses Deploy on a Release release in Production, protected, ' +
                'Grant asks for a confirm, a passkey and 1 approval, then runs deploy.yml.'
        )
        expect(nav().map((each) => each.textContent)).toEqual([
            'Basics',
            'Availability',
            'Inputs',
            'Executor',
            'Mapping',
            'Guards',
            'Lock',
            'Rules',
            'Result',
            'Notify'
        ])
        expect([...document.querySelectorAll('details.fold')]).toHaveLength(10)
        expect(fold('guards').querySelector('summary')?.textContent).toBe(
            'GuardsA confirm, a passkey and 1 approval'
        )
        // One with no form of its own starts folded.
        expect(fold('notify').open).toBe(false)
    })

    it('opens the section a part of the sentence comes from, and takes the keyboard there', async () => {
        const router = await open()

        await click(part('a confirm'))

        expect(fold('guards').open).toBe(true)
        expect(document.activeElement).toBe(fold('guards').querySelector('summary'))
        expect(router.state.location.search).toEqual({ section: 'guards' })

        await click(nav()[6])
        expect(fold('lock').open).toBe(true)
        expect(fold('guards').open).toBe(true)
        expect(nav()[6]?.getAttribute('aria-current')).toBe('true')
    })

    it('leaves the scroll where the section is, as the address follows', async () => {
        await open()
        const scrolled = vi.spyOn(window, 'scrollTo')

        await click(nav()[9])
        await click(part('deploy.yml'))

        expect(scrolled).not.toHaveBeenCalled()
    })

    it('goes to a section already open at once, and to none later', async () => {
        await open('/projects/web/configure/actions/deploy?section=guards')
        ;(nav()[5] as HTMLButtonElement).focus()

        await click(nav()[5])
        expect(document.activeElement).toBe(fold('guards').querySelector('summary'))

        ;(nav()[0] as HTMLButtonElement).focus()
        await click(fold('lock').querySelector('summary'))
        expect(fold('lock').open).toBe(true)
        expect(document.activeElement).not.toBe(fold('guards').querySelector('summary'))
    })

    it('keeps the key of the item pressed in the address of a part', async () => {
        await open('/projects/web/configure/actions/deploy?at=k9')

        expect(part('deploy.yml')?.getAttribute('href')).toBe('?section=executor&at=k9')
    })

    it('opens the section its address asks for', async () => {
        await open('/projects/web/configure/actions/deploy?section=executor')

        expect(fold('executor').open).toBe(true)
        expect(fold('basics').open).toBe(false)
    })

    it('starts anew on another action, and opens the section a changed address asks for', async () => {
        const router = await open(undefined, [deploy, action('rollback', 'Roll back', { order: 1 })])
        const to = async (path: string, search: Record<string, string> = {}) => {
            await act(async () => router.navigate({ to: path, search } as never))
            await settle()
        }
        await click(nav()[9])

        await to('/projects/web/configure/actions/rollback')
        expect(document.querySelector('h1')?.textContent).toBe('Roll back')
        expect(fold('notify').open).toBe(false)

        await to('/projects/web/configure/actions/rollback', { section: 'lock' })
        expect(fold('lock').open).toBe(true)
        expect(document.activeElement).toBe(fold('lock').querySelector('summary'))
        await act(async () => router.history.back())
        await settle()
        expect(router.state.location.search).toEqual({})
    })

    it('says what the list says of actions that are no list it can show', async () => {
        await open(undefined, [deploy, null])

        expect(text()).toContain('The actions in the draft are not a list the builder can show.')
        expect(text()).not.toContain('No such action')
    })

    it('says where a section not built yet is changed, to who may change it', async () => {
        await open('/projects/web/configure/actions/deploy?section=notify')

        expect(fold('notify').textContent).toContain(
            'For now this is changed in the JSON of the configuration.'
        )
        expect(fold('notify').querySelector('a')?.getAttribute('href')).toBe('/projects/web')
    })

    it('says nothing of changing to someone who may only look', async () => {
        server.permissions = []
        published({ ...guarded, actions: [deploy] })
        server.localExecutors = kinds
        await render('/projects/web/configure/actions/deploy?section=notify')
        await settle()

        expect(document.querySelector('h1')?.textContent).toBe('Deploy')
        expect(text()).not.toContain('For now this is changed')
    })

    it('names the rules that name the action', async () => {
        const rules = [{ id: 'patch', name: 'Patch releases', when: 'true', then: { recommend: 'deploy' } }]
        server.localExecutors = kinds
        server.draft = draftAt(1, { ...guarded, rules, actions: [deploy] })
        await render('/projects/web/configure/actions/deploy?section=rules')
        await settle()

        expect(fold('rules').textContent).toContain('Patch releases')
    })

    it('counts what is to fix, in its section and above, and leads there', async () => {
        const broken = action('deploy', 'Deploy', {
            availability: { releaseTypes: ['gone'], environments: ['production'] }
        })
        await open(undefined, [broken])

        expect(nav()[1]?.textContent).toBe('Availability1 to fix')
        expect(fold('availability').textContent).toContain('gone')
        const line = [...document.querySelectorAll('button')].find((each) =>
            each.textContent?.startsWith('1 to fix:')
        )
        await click(line)
        expect(fold('availability').open).toBe(true)
    })

    it('marks what is not live yet, and says what the mark means', async () => {
        published({ ...guarded, actions: [{ ...deploy, label: 'Ship' }] })
        await open()

        const marked = [...document.querySelectorAll('.sentence__part--draft')].map(
            (each) => each.textContent
        )
        expect(marked).toEqual(['Deploy (not live yet)'])
        expect(text()).toContain('Dashed parts are in the draft and not live yet.')
    })

    it('says so for an action that is not in the draft, and leads back to the list', async () => {
        await open('/projects/web/configure/actions/gone')

        expect(document.querySelector('h1')?.textContent).toBe('No such action')
        expect(text()).toContain('This action is not in the draft.')
        const back = [...document.querySelectorAll('a')].find(
            (each) => each.textContent === 'Back to the actions'
        )
        expect(back?.getAttribute('href')).toBe('/projects/web/configure/actions')
    })

    it('speaks of the configuration, not a draft, to who may only look', async () => {
        server.permissions = []
        published({ ...guarded, actions: [deploy] })
        await render('/projects/web/configure/actions/gone')
        await settle()

        expect(text()).toContain('This action is not in the configuration.')
    })

    it('opens the one pressed where two have one id, and says so where it cannot tell', async () => {
        vi.stubGlobal('confirm', () => true)
        const twin = action('deploy', 'Deploy too', { order: 1 })
        const router = await open('/projects/web/configure/actions', [deploy, twin])

        const name = [...document.querySelectorAll('.actrow h2 a')].find(
            (each) => each.textContent === 'Deploy too'
        )
        await click(name)

        expect(document.querySelector('h1')?.textContent).toBe('Deploy too')
        expect(router.state.location.pathname).toBe('/projects/web/configure/actions/deploy')
        // The key is counted anew by each load, so that after one it may name the other.
        expect(text()).toContain('2 actions have this id. Check that this is the one you meant')
    })

    it('says that it shows the first of two, where the address names neither', async () => {
        const twin = action('deploy', 'Deploy too', { order: 1 })
        await open(undefined, [deploy, twin])

        expect(document.querySelector('h1')?.textContent).toBe('Deploy')
        expect(text()).toContain('2 actions have this id. This is the first of them')
    })

    it('is reached by the name of a row', async () => {
        const router = await open('/projects/web/configure/actions')
        const name = document.querySelector('.actrow h2 a')

        expect(name?.getAttribute('href')).toBe('/projects/web/configure/actions/deploy')
        await click(name)
        expect(router.state.location.pathname).toBe('/projects/web/configure/actions/deploy')
    })

    it('is under Actions in the menu and in the way here', async () => {
        vi.stubGlobal('confirm', () => true)
        server.draft = draftAt(1, { ...guarded, actions: [deploy] })
        await render('/projects/web/configure/actions/deploy', true)
        await settle()

        const menu = [...document.querySelectorAll('nav[aria-label="Project"] a')].find(
            (each) => each.textContent === 'Actions'
        )
        expect(menu?.getAttribute('aria-current')).toBe('page')
        expect(document.querySelector('nav[aria-label="Breadcrumb"]')?.textContent).toContain('ActionsAction')
    })
})
