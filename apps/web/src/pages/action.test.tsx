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
        expect(document.querySelectorAll('details.fold[open]')).toHaveLength(10)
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
        await click(fold('lock').querySelector('summary'))
        expect(fold('lock').open).toBe(false)

        await to('/projects/web/configure/actions/rollback')
        expect(document.querySelector('h1')?.textContent).toBe('Roll back')
        expect(fold('lock').open).toBe(true)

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

    it('says a release by its article, and where what is asked stands', async () => {
        const ota = { ...starter, releaseTypes: [{ id: 'ota', name: 'OTA' }] }
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...ota,
            actions: [
                action('deploy', 'Deploy', {
                    availability: { releaseTypes: ['ota'], environments: [] },
                    lock: { scope: 'release' }
                })
            ]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(sentence()?.textContent).toBe(
            'When a Deployer or Project admin presses Deploy on an OTA release, Grant runs deploy.yml.'
        )
    })

    it('names a place that is chosen and not there, and what may ask for more', async () => {
        const rules = [{ id: 'late', name: 'Late', when: 'true', then: { warn: ['deploy'] } }]
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...starter,
            rules,
            actions: [
                action('deploy', 'Deploy', {
                    availability: { releaseTypes: ['release'], environments: ['preview'] }
                })
            ]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(sentence()?.textContent).toBe(
            'When a Deployer or Project admin presses Deploy on a Release release in missing: preview, ' +
                'Grant runs deploy.yml. A rule may ask for more.'
        )
    })

    it('joins the places one ask applies to with and, not or', async () => {
        const environments = [
            { id: 'dev', name: 'Development', color: 'cyan' },
            { id: 'staging', name: 'Staging', color: 'yellow', policies: { approvals: { required: 1 } } },
            {
                id: 'production',
                name: 'Production',
                color: 'orange',
                policies: { approvals: { required: 1 } }
            }
        ]
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...starter,
            environments,
            actions: [
                action('deploy', 'Deploy', {
                    availability: {
                        releaseTypes: ['release'],
                        environments: ['dev', 'staging', 'production']
                    }
                })
            ]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(sentence()?.textContent).toContain('asks for 1 approval on Staging and Production')
        expect(sentence()?.textContent).not.toContain('asks for 1 approval on Staging or Production')
    })

    it('joins every pair of asks with and after', async () => {
        const environments = [1, 2, 3].map((required, index) => ({
            id: ['dev', 'staging', 'production'][index] as string,
            name: ['Development', 'Staging', 'Production'][index] as string,
            color: ['cyan', 'yellow', 'orange'][index] as string,
            policies: { approvals: { required } }
        }))
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...starter,
            environments,
            actions: [
                action('deploy', 'Deploy', {
                    availability: {
                        releaseTypes: ['release'],
                        environments: ['dev', 'staging', 'production']
                    }
                })
            ]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        const line = fold('guards').querySelector('summary')?.textContent ?? ''
        expect(line).toContain(
            '1 approval on Development, and after 2 approvals on Staging, and after 3 approvals on Production'
        )
        expect(line.split(', and after ')).toHaveLength(3)
    })

    it('writes a lock scope that is no known word as the JSON page holds it', async () => {
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...guarded,
            actions: [action('deploy', 'Deploy', { lock: { scope: ['none'] } })]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(fold('lock').querySelector('summary')?.textContent).toContain('["none"]')
        expect(fold('lock').querySelector('summary')?.textContent).not.toContain('None')
    })

    it('leads from a sentence nobody can press to Guards, marked as not live', async () => {
        published({
            ...guarded,
            actions: [action('deploy', 'Deploy', { guards: { run: { roles: ['deployer'] } } })]
        })
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...guarded,
            actions: [action('deploy', 'Deploy', { guards: { run: { groups: ['ops'] } } })]
        })
        const router = await render('/projects/web/configure/actions/deploy')
        await settle()

        const who = part('someone')
        expect(who).toBeDefined()
        expect(who?.className).toContain('sentence__part--draft')
        await click(who)

        expect(fold('guards').open).toBe(true)
        expect(router.state.location.search).toEqual({ section: 'guards' })
    })

    it('says that nobody can press it where its list names groups alone', async () => {
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...guarded,
            actions: [action('deploy', 'Deploy', { guards: { run: { groups: ['ops'] } } })]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(sentence()?.textContent).toBe(
            'Nobody can press it yet. When someone presses Deploy on a Release release in Production, protected, ' +
                'Grant asks for a confirm, a passkey and 1 approval, then runs deploy.yml.'
        )
    })

    it('names people by number where they are named', async () => {
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...guarded,
            actions: [
                action('deploy', 'Deploy', {
                    guards: { run: { users: ['a@acme.test', 'b@acme.test'] } }
                })
            ]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(sentence()?.textContent).toContain('When one of 2 named people presses Deploy')
    })

    it('says each section in one line', async () => {
        const rich = {
            ...guarded,
            environments: [
                { id: 'staging', name: 'Staging' },
                { id: 'production', name: 'Production', protected: true }
            ],
            releaseTypes: [{ id: 'release', name: 'Release' }],
            rules: [{ id: 'r', name: 'R', when: 'true', then: { recommend: 'deploy' } }],
            channels: [{ id: 'ship' }, { id: 'ops' }],
            actions: [
                action('deploy', 'Deploy', {
                    style: 'danger',
                    availability: {
                        releaseTypes: ['release'],
                        environments: ['staging', 'production'],
                        visibleWhen: "release.status == 'ready'"
                    },
                    inputs: [{ key: 'a' }, { key: 'b' }],
                    executor: { kind: 'manual.checklist', config: { workflow: 'deploy.yml' } },
                    mapping: { tag: '{{ release.tag }}' },
                    lock: { scope: 'release', group: 'ship' },
                    result: { mode: 'callback', timeout: '30m' },
                    notify: [{ events: ['run.finished'], channels: ['ship', 'ops'] }]
                })
            ]
        }
        server.localExecutors = kinds
        server.localExecutors = [
            {
                kind: 'manual.checklist',
                name: 'Test run',
                settings: [
                    { key: 'workflow', label: 'Workflow', help: '', type: 'text' as const, required: true }
                ]
            }
        ]
        server.draft = draftAt(1, rich)
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(fold('basics').querySelector('summary')?.textContent).toContain('deploy, a danger button')
        expect(fold('availability').querySelector('summary')?.textContent).toContain(
            'Release, on Staging and Production, with a condition'
        )
        expect(fold('inputs').querySelector('summary')?.textContent).toContain('2 inputs')
        expect(fold('executor').querySelector('summary')?.textContent).toContain('Test run, deploy.yml')
        expect(fold('mapping').querySelector('summary')?.textContent).toContain('1 value mapped')
        expect(fold('guards').querySelector('summary')?.textContent).toContain(
            'A typed confirm, a passkey and 1 approval on Production'
        )
        expect(fold('lock').querySelector('summary')?.textContent).toContain(
            'ship, one at a time per release'
        )
        expect(fold('rules').querySelector('summary')?.textContent).toContain('1 rule names it')
        expect(fold('result').querySelector('summary')?.textContent).toContain(
            'Reported back by a callback, up to 30m'
        )
        expect(fold('notify').querySelector('summary')?.textContent).toContain('Also to 2 channels')
    })

    it('keeps a name with markup as it is written', async () => {
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...guarded,
            environments: [{ ...guarded.environments[0], name: 'EU <west>' }],
            actions: [action('deploy', 'Deploy')]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(fold('availability').querySelector('summary')?.textContent).toContain('EU <west>')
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
