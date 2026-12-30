// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The list of a project's environments (04 §7) against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, render, scriptedPages, sent, server, settle, type } from './project-pages.fixtures.tsx'
import { asPublished } from './published.fixtures.ts'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const development = { id: 'development', name: 'Development', color: 'cyan' }
const staging = { id: 'staging', name: 'Staging', color: 'yellow' }
const production = { id: 'production', name: 'Production', color: 'orange', protected: true }
const deploy = {
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist' }
}
const withPlaces = (environments: unknown, rest: Record<string, unknown> = {}) => ({
    ...starter,
    environments,
    ...rest
})
const open = async (document: unknown = withPlaces([development, staging, production])) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/environments')
}

const rows = () => [...window.document.querySelectorAll('.envbig')]
const names = () => rows().map((row) => row.querySelector('h2 span')?.textContent)
const row = (name: string) => rows().find((each) => each.querySelector('h2 span')?.textContent === name)
const text = () => window.document.querySelector('main')?.textContent ?? ''
const labelled = (label: string) =>
    window.document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const switchOf = (name: string) =>
    window.document.querySelector<HTMLInputElement>(`input[aria-label="Protected: ${name}"]`)
const click = async (target: HTMLElement | null | undefined) => {
    if (!target) throw new Error(`Nothing to press in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const dialog = () => window.document.querySelector('dialog')
const inDialog = (label: string) =>
    click([...(dialog()?.querySelectorAll('button') ?? [])].find((each) => each.textContent === label))
const nameBox = () => dialog()?.querySelector('input:not([type])') as HTMLInputElement
const colorBox = (name: string) =>
    [...(dialog()?.querySelectorAll('.swatches label') ?? [])]
        .find((each) => each.textContent === name)
        ?.querySelector('input')
const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { environments: Record<string, unknown>[] } })
        ?.document.environments

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the list of environments', () => {
    it('lists them as publishing orders them, each with its colour by name', async () => {
        await open(
            withPlaces([
                { ...production, order: 2 },
                { ...development, order: 0 },
                { id: 'staging', name: 'Staging', order: 1 }
            ])
        )

        expect(names()).toEqual(['Development', 'Staging', 'Production'])
        expect(row('Development')?.textContent).toContain('Cyan')
        // No colour written: the one publishing gives by its place in the list.
        expect(row('Staging')?.textContent).toContain('Orange')
        expect(row('Production')?.textContent).toContain('(protected)')
    })

    it('says how each opens, by the rules a run is judged by', async () => {
        await open(
            withPlaces([
                development,
                {
                    ...production,
                    policies: {
                        approvals: { required: 2 },
                        freeze: [{ id: 'w', cron: '0 18 * * FRI', duration: '62h', reason: 'Weekend' }],
                        freezeDates: [
                            { id: 'a', start: '2099-01-01T00:00:00+07:00', end: '2099-01-02T00:00:00+07:00' },
                            {}
                        ],
                        businessHours: { days: {}, outside: 'require_approval' }
                    }
                }
            ])
        )

        expect(row('Development')?.textContent).toContain(
            'Nobody has to approve a run. It is open at any time.'
        )
        expect(row('Production')?.textContent).toContain(
            'A run waits for 2 approvals. Whoever runs it confirms with a passkey. As it is protected, a run is always confirmed and nobody approves their own. Frozen Friday 18:00 to Monday 08:00, every week. It is frozen for 2 ranges of dates. Outside office hours a run needs an approval.'
        )
    })

    it('says the same of them as publishing stores them, with every default written', async () => {
        const published = asPublished(withPlaces([development, production]))
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: published
        }
        await open(published)

        expect(row('Development')?.textContent).toContain(
            'Nobody has to approve a run. It is open at any time.'
        )
        expect(row('Production')?.textContent).toContain(
            'A run waits for 1 approval. Whoever runs it confirms with a passkey. As it is protected, a run is always confirmed and nobody approves their own. It is open at any time.'
        )
    })

    it('counts the ranges of dates that are not over', async () => {
        const dates = (id: string, year: number) => ({
            id,
            start: `${year}-01-01T00:00:00+07:00`,
            end: `${year}-01-02T00:00:00+07:00`,
            reason: id
        })
        await open(
            asPublished(
                withPlaces([
                    { ...development, policies: { freezeDates: [dates('past', 2020)] } },
                    { ...staging, policies: { freezeDates: [dates('old', 2021), dates('new', 2099)] } }
                ])
            )
        )

        expect(row('Development')?.textContent).toContain('It is open at any time.')
        expect(row('Staging')?.textContent).toContain('It is frozen for 1 range of dates.')
    })

    it('says what the organization requires of a protected one, as its own', async () => {
        await open()

        expect(text()).toContain('Your organization asks at least 1 approval of a protected environment.')
        expect(text()).toContain('nobody approves their own')
        expect(text()).toContain('published once another person approves it')
    })

    it('says so where what the organization requires cannot be read', async () => {
        server.guardrails = null
        await open()

        expect(text()).toContain('could not read what your organization requires')
        expect(names()).toHaveLength(3)
    })

    it('leads to the actions that run in each', async () => {
        await open(withPlaces([development, production], { actions: [deploy] }))

        expect(row('Development')?.textContent).toContain('No action runs here yet')
        const summary = row('Production')?.querySelector('summary')
        expect(summary?.textContent).toBe('1 action runs here')
        expect(row('Production')?.querySelector('details a')?.getAttribute('href')).toBe(
            '/projects/web/configure/actions/deploy'
        )
    })

    it('shows what is wrong with an environment on its own row', async () => {
        await open(withPlaces([development, { ...production, policies: { approvals: { required: 0 } } }]))

        expect(row('Production')?.textContent).toContain('requires no approvals')
        expect(row('Development')?.textContent).not.toContain('requires no approvals')
    })

    it('leaves alone what it cannot read as a list', async () => {
        await open(withPlaces('production'))

        expect(text()).toContain('written in a way this page cannot show')
        expect(labelled('Move Production up')).toBeNull()
        expect(text()).not.toContain('Add an environment')
    })

    it('does not break on items of the wrong shape', async () => {
        await open(
            withPlaces([
                { id: 7, name: {}, color: 'mauve', order: 'last', policies: 'none', protected: 'yes' },
                production
            ])
        )

        expect(rows()).toHaveLength(2)
        expect(rows()[0]?.textContent).toContain('Colour written as mauve')
        expect(rows()[0]?.getAttribute('data-place')).toBeNull()
    })

    it('does not break on an object where a text belongs', async () => {
        const odd = { toString: 1 }
        await open(
            withPlaces([{ id: odd, name: odd, color: odd }, production], {
                actions: [{ ...deploy, label: odd }]
            })
        )

        expect(names()).toEqual(['Unnamed environment', 'Production'])
        expect(row('Production')?.querySelector('details a')?.textContent).toBe('deploy')
    })

    it('calls an action with no name and no id an action without a name', async () => {
        await open(withPlaces([production], { actions: [{ ...deploy, id: undefined, label: undefined }] }))

        expect(row('Production')?.querySelector('details li')?.textContent).toBe('Without a name')
    })
})

describe('adding an environment', () => {
    it('offers the three usual ones in one press where there is none', async () => {
        await open(withPlaces([]))
        await click(
            [...window.document.querySelectorAll('button')].find((each) =>
                each.textContent?.startsWith('Add Development')
            )
        )

        expect(saved()).toEqual([development, staging, production])
        expect(names()).toEqual(['Development', 'Staging', 'Production'])
        expect(window.document.activeElement?.tagName).toBe('H1')
    })

    it('keeps the keyboard on the page after adding the first one', async () => {
        await open(withPlaces([]))
        const add = [...window.document.querySelectorAll('button')].filter(
            (each) => each.textContent === 'Add an environment'
        )
        add.at(-1)?.focus()
        await click(add.at(-1))
        await type(nameBox(), 'Production')
        await inDialog('Add')

        expect(window.document.activeElement?.tagName).toBe('H1')
    })

    it('makes the id from the name, with the colour chosen', async () => {
        await open(withPlaces([production]))
        await click(
            [...window.document.querySelectorAll('button')].find(
                (each) => each.textContent === 'Add an environment'
            )
        )
        await type(nameBox(), 'Production')
        await inDialog('Add')

        // The name is taken: nothing is written.
        expect(dialog()?.textContent).toContain('Another environment has this name')
        expect(sent('PUT', '/draft')).toHaveLength(0)

        await type(nameBox(), 'EU Production')
        await click(colorBox('Violet'))
        await inDialog('Add')

        expect(saved()).toEqual([production, { id: 'eu-production', name: 'EU Production', color: 'violet' }])
        expect(dialog()).toBeNull()
    })

    it('puts it last where the others say their places', async () => {
        await open(
            withPlaces([
                { ...production, order: 5 },
                { ...staging, order: 1 }
            ])
        )
        await click(
            [...window.document.querySelectorAll('button')].find(
                (each) => each.textContent === 'Add an environment'
            )
        )
        await type(nameBox(), 'Canary')
        await inDialog('Add')

        expect(saved()?.at(-1)).toMatchObject({ id: 'canary', order: 6 })
        expect(names()).toEqual(['Staging', 'Production', 'Canary'])
    })

    it('refuses a name that is empty, and keeps the reserved ids out', async () => {
        await open(withPlaces([production]))
        await click(
            [...window.document.querySelectorAll('button')].find(
                (each) => each.textContent === 'Add an environment'
            )
        )
        await inDialog('Add')
        expect(dialog()?.textContent).toContain('Give the environment a name.')

        await type(nameBox(), 'All')
        await inDialog('Add')
        expect(saved()?.at(-1)?.id).toBe('all-2')
    })
})

describe('changing one', () => {
    it('renames without changing the id, and writes only what changed', async () => {
        await open(withPlaces([{ id: 'production', name: 'Production' }]))
        await click(labelled('Name and colour of Production'))
        expect(dialog()?.textContent).toContain('ID: production.')
        await type(nameBox(), 'Live')
        await inDialog('Save to draft')

        expect(saved()).toEqual([{ id: 'production', name: 'Live' }])
    })

    it('writes the colour chosen', async () => {
        await open(withPlaces([production]))
        await click(labelled('Name and colour of Production'))
        await click(colorBox('Red'))
        await inDialog('Save to draft')

        expect(saved()?.[0]).toMatchObject({ name: 'Production', color: 'red' })
    })

    it('protects, and takes the protection off by leaving the field out', async () => {
        await open(withPlaces([staging]))
        await click(switchOf('Staging'))
        expect(saved()?.[0]?.protected).toBe(true)

        await click(switchOf('Staging'))
        expect(saved()?.[0]).toEqual(staging)
    })

    /** A project as it is once published: the draft opens with every default written. */
    const openPublished = async (environment: Record<string, unknown>) => {
        const document = asPublished(withPlaces([environment]))
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document
        }
        await open(document)

        return document.environments[0]
    }

    it('protects a published one without the defaults holding it back, and back again', async () => {
        const published = await openPublished(staging)
        await click(switchOf('Staging'))

        expect(saved()?.[0]?.protected).toBe(true)
        expect(saved()?.[0]?.policies).not.toHaveProperty('stepUp')
        expect(saved()?.[0]?.policies).not.toHaveProperty('approvals.required')
        expect(row('Staging')?.textContent).toContain('A run waits for 1 approval.')
        expect(row('Staging')?.textContent).not.toContain('requires no approvals')

        await click(switchOf('Staging'))
        expect(saved()?.[0]).toEqual(published)
    })

    it('takes the protection off a published one, with what it asked for by itself', async () => {
        const published = await openPublished(production)
        await click(switchOf('Production'))

        expect(saved()?.[0]?.policies).not.toHaveProperty('stepUp')
        expect(saved()?.[0]?.policies).not.toHaveProperty('approvals.required')
        expect(row('Production')?.textContent).toContain('Nobody has to approve a run. It is open')

        await click(switchOf('Production'))
        expect(saved()?.[0]).toEqual(published)
    })

    it('keeps through protection what asks for more than it gives by itself', async () => {
        await openPublished({ ...staging, policies: { approvals: { required: 2 }, stepUp: true } })
        await click(switchOf('Staging'))
        await click(switchOf('Staging'))

        expect(saved()?.[0]?.policies).toMatchObject({ approvals: { required: 2 }, stepUp: true })
    })

    it('puts back on the way back what was never published', async () => {
        const chosen = { ...staging, policies: { approvals: { required: 1 }, stepUp: true } }
        await open(withPlaces([chosen]))
        await click(switchOf('Staging'))
        await click(switchOf('Staging'))

        expect(saved()?.[0]).toEqual(chosen)
    })

    it('puts back on the way back what differs from what is published', async () => {
        const document = asPublished(withPlaces([{ ...staging, policies: { stepUp: true } }]))
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document
        }
        const unticked = {
            ...document.environments[0],
            policies: { ...document.environments[0].policies, stepUp: false }
        }
        await open({ ...document, environments: [unticked] })
        await click(switchOf('Staging'))
        await click(switchOf('Staging'))

        expect(saved()?.[0]).toEqual(unticked)
    })

    it('leaves on the way back what was changed since the press', async () => {
        const chosen = { ...production, policies: { approvals: { required: 1 }, stepUp: true } }
        const unprotected = { id: 'production', name: 'Production', color: 'orange' }
        await open(withPlaces([development, chosen]))
        await click(switchOf('Production'))
        const theirs = { ...unprotected, policies: { approvals: { required: 3 } } }
        server.draft = draftAt(5, withPlaces([development, theirs]))
        await click(switchOf('Development'))
        await click(switchOf('Production'))

        expect(saved()?.[1]).toEqual({
            ...production,
            policies: { approvals: { required: 3 }, stepUp: true }
        })
    })

    it('keeps in a draft that was never published what asks for more than protection does', async () => {
        await open(withPlaces([{ ...production, policies: { approvals: { required: 2 }, stepUp: true } }]))
        await click(switchOf('Production'))

        expect(saved()?.[0]?.policies).toEqual({ approvals: { required: 2 } })
    })

    it('keeps a colour someone chose while only the name was changed', async () => {
        const places = (color: string) => withPlaces([development, { ...staging, color }])
        await open(places('yellow'))
        await click(labelled('Name and colour of Staging'))
        server.draft = draftAt(2, places('pink'))
        await click(switchOf('Development'))
        await type(nameBox(), 'Quality')
        await inDialog('Save to draft')

        expect(saved()?.[1]).toMatchObject({ name: 'Quality', color: 'pink' })
    })

    it('does not write back over what someone changed while the name was open', async () => {
        const places = (name: string) => withPlaces([development, { ...staging, name }])
        await open(places('Staging'))
        await click(labelled('Name and colour of Staging'))
        server.draft = draftAt(2, places('Quality'))
        await click(switchOf('Development'))
        await click(colorBox('Red'))
        await inDialog('Save to draft')

        expect(saved()?.[1]).toMatchObject({ name: 'Quality', color: 'red' })
    })

    it('keeps an off switch written where what is published writes it', async () => {
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asPublished(withPlaces([{ ...staging, protected: false }]))
        }
        await open(withPlaces([{ ...staging, protected: true }]))
        await click(switchOf('Staging'))

        expect(saved()?.[0]?.protected).toBe(false)
    })

    it('moves one, keeping each colour with its place and the keyboard on the row', async () => {
        await open(
            withPlaces([
                { id: 'a', name: 'A' },
                { id: 'b', name: 'B' }
            ])
        )
        await click(labelled('Move B up'))

        // Written without colours: each keeps the one it showed.
        expect(saved()).toEqual([
            { id: 'b', name: 'B', color: 'yellow' },
            { id: 'a', name: 'A', color: 'cyan' }
        ])
        expect(names()).toEqual(['B', 'A'])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Move B down')
        expect(window.document.querySelector('[role="status"].sr-only')?.textContent).toBe(
            'Moved B to position 1.'
        )
    })

    it('moves by trading the places written, so the order holds with `order` too', async () => {
        await open(
            withPlaces([
                { ...staging, order: 2 },
                { ...development, order: 1 },
                { ...production, order: 3 }
            ])
        )
        await click(labelled('Move Production up'))

        expect(names()).toEqual(['Development', 'Production', 'Staging'])
        expect(saved()?.map(({ id, order }) => [id, order])).toEqual([
            ['production', 2],
            ['development', 1],
            ['staging', 3]
        ])
    })

    it('offers nothing to change to someone who may only look', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asPublished(withPlaces([development, production]))
        }
        await render('/projects/web/configure/environments')

        expect(names()).toEqual(['Development', 'Production'])
        expect(labelled('Move Development down')).toBeNull()
        expect(labelled('Name and colour of Production')).toBeNull()
        expect(switchOf('Production')?.disabled).toBe(true)
        expect(text()).not.toContain('Add an environment')
    })

    it('offers nothing to change while a revision waits for approval', async () => {
        server.draft = { ...draftAt(1, withPlaces([production])), status: 'pending_approval' }
        await render('/projects/web/configure/environments')

        expect(switchOf('Production')?.disabled).toBe(true)
        expect(labelled('Name and colour of Production')).toBeNull()
    })

    it('marks everything that changes a band as not for a narrow screen', async () => {
        await open()

        const controls = rows().flatMap((each) => [...each.querySelectorAll('button, input')])
        expect(controls.length).toBeGreaterThan(0)
        expect(controls.filter((each) => !each.closest('.edits'))).toEqual([])
    })
})

describe('in Thai', () => {
    it('says the page and how each opens', async () => {
        await chooseLocale('th', false)
        await open(withPlaces([production]))

        expect(row('Production')?.textContent).toContain('ส้ม')
        expect(row('Production')?.textContent).toContain('Run ต้องรออนุมัติ 1 ครั้ง')
        expect(text()).toContain('องค์กรกำหนดว่า')
    })
})

describe('removing one', () => {
    const used = withPlaces([development, production], {
        actions: [
            deploy,
            {
                id: 'seed',
                label: 'Seed data',
                availability: {
                    releaseTypes: ['release'],
                    environments: [],
                    visibleWhen: 'environment.id == "production"'
                },
                inputs: [{ key: 'from', filter: { deployedTo: ['production'] } }],
                executor: { kind: 'manual.checklist' }
            }
        ],
        rules: [
            {
                id: 'slow',
                name: 'Slow Fridays',
                when: 'true',
                appliesTo: { environments: ['production'] },
                then: { warn: ['deploy'] }
            },
            {
                id: 'named',
                name: 'Named in CEL',
                when: 'environment.id in ["qa", "production"]',
                then: { warn: ['deploy'] }
            }
        ],
        cards: [
            {
                event: 'release.created',
                blocks: [{ type: 'actions', items: [{ actionId: 'deploy', environmentId: 'production' }] }]
            }
        ],
        routing: [{ id: 'prod', when: 'event.environment.id == "production"', channels: ['chat'] }]
    })
    const listed = () => [...(dialog()?.querySelectorAll('.uses li') ?? [])].map((each) => each.textContent)

    it('lists what still uses it, and does not offer to remove it', async () => {
        await open(used)
        await click(labelled('Remove Production'))

        expect(dialog()?.textContent).toContain('Production is still used')
        expect(listed()).toEqual([
            'The action Deploy runs there.',
            'An input of the action Seed data is filtered by it.',
            'A condition of the action Seed data names it.',
            'The rule Slow Fridays applies to it or names it.',
            'The rule Named in CEL applies to it or names it.',
            'A card for release.created has a button for it.',
            'The route prod names it in its condition.'
        ])
        expect([...(dialog()?.querySelectorAll('button') ?? [])].map((each) => each.textContent)).toEqual([
            'Close'
        ])
        expect(dialog()?.querySelector('a[href="/projects/web/configure/rules/slow"]')).not.toBeNull()
        expect(dialog()?.querySelector('a[href="/projects/web/configure/actions/deploy"]')).not.toBeNull()
    })

    it('is not misled by another id that only starts the same', async () => {
        await open(
            withPlaces([staging, production], {
                rules: [{ id: 'r', name: 'R', when: 'environment.id == "production-eu"', then: {} }],
                routing: [{ id: 'x', when: 'release.environment.id == "production"', channels: [] }]
            })
        )
        await click(labelled('Remove Production'))

        expect(dialog()?.textContent).toContain('Remove Production?')
    })

    it('lists a route that reads what a release has deployed there', async () => {
        const route = (id: string, when: string) => ({ id, when, channels: [] })
        await open(
            withPlaces([staging, production], {
                routing: [
                    route('map', 'event.release.deployments.staging.status == "succeeded"'),
                    route('key', 'has(release.deployments) && "staging" in event.release.deployments'),
                    route('index', "release.deployments['staging'].runNumber > 1"),
                    route('longer', 'release.deployments.staging_eu.runNumber > 1')
                ]
            })
        )
        await click(labelled('Remove Staging'))

        expect(listed()).toEqual(
            ['map', 'key', 'index'].map((id) => `The route ${id} names it in its condition.`)
        )
    })

    // Removed, the id is never where a release has succeeded: what waits for it would wait for good.
    it('lists a route that asks whether a release has succeeded there', async () => {
        const route = (id: string, when: string) => ({ id, when, channels: [] })
        await open(
            withPlaces([staging, production], {
                routing: [
                    route('not', '!("staging" in release.succeededEnvironments)'),
                    route('first', "event.release['succeededEnvironments'][0] == 'staging'"),
                    route('longer', '"staging_eu" in release.succeededEnvironments'),
                    route('text', 'release.tag == "staging"')
                ]
            })
        )
        await click(labelled('Remove Staging'))

        expect(listed()).toEqual(['not', 'first'].map((id) => `The route ${id} names it in its condition.`))
    })

    it('does not break on an object where a name belongs', async () => {
        const odd = { toString: 1 }
        await open(
            withPlaces([staging, production], {
                actions: [{ ...deploy, id: odd, label: odd }],
                routing: [{ id: odd, name: odd, when: 'environment.id == "production"', channels: [] }]
            })
        )
        await click(labelled('Remove Production'))

        expect(listed()).toEqual([
            'The action Without a name runs there.',
            'The route Without a name names it in its condition.'
        ])
    })

    it('says so where a part that may name it cannot be read', async () => {
        await open(withPlaces([staging, production], { rules: 'none', cards: 7 }))
        await click(labelled('Remove Staging'))

        expect(dialog()?.textContent).toContain('Staging may still be used')
        expect(dialog()?.textContent).toContain('Some of the rules and cards are written')
        expect(dialog()?.textContent).not.toContain('Remove Staging?')
    })

    it('removes one that nothing uses, and puts the keyboard on the next', async () => {
        await open(withPlaces([development, staging, production]))
        await click(labelled('Remove Staging'))
        await inDialog('Remove')

        expect(saved()?.map(({ id }) => id)).toEqual(['development', 'production'])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Remove Production')
    })

    it('says what removing the last one means, and goes to the heading', async () => {
        await open(withPlaces([production]))
        await click(labelled('Remove Production'))
        expect(dialog()?.textContent).toContain('at least one environment')
        await inDialog('Remove')

        expect(saved()).toEqual([])
        expect(text()).toContain('No environment yet')
        expect(window.document.activeElement?.tagName).toBe('H1')
    })

    it('lets one of two with one id go, as the other keeps what names it', async () => {
        await open(withPlaces([production, { ...production, name: 'Copy' }], { actions: [deploy] }))
        await click(labelled('Remove Copy'))

        expect(dialog()?.textContent).toContain('Remove Copy?')
    })

    it('lists in Thai', async () => {
        await chooseLocale('th', false)
        await open(used)
        await click(window.document.querySelector<HTMLElement>('button[aria-label="ลบ Production"]'))

        expect(dialog()?.textContent).toContain('Production ยังถูกใช้อยู่')
        expect(listed()[0]).toBe('Action Deploy Run ที่นี่')
    })
})
