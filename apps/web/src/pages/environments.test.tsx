// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The list of a project's environments (04 §7) against a scripted server.
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, render, scriptedPages, server } from './project-pages.fixtures.tsx'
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
            'A run waits for 2 approvals. Whoever runs it confirms with a passkey. As it is protected, a run is always confirmed and nobody approves their own. It has 1 recurring freeze. It is frozen for 2 ranges of dates. Outside office hours a run needs an approval.'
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
        expect(rows()).toHaveLength(0)
        expect(text()).not.toContain('No environment yet')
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

describe('who may only look', () => {
    it('reads what is published', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asPublished(withPlaces([production]))
        }
        await render('/projects/web/configure/environments')

        expect(names()).toEqual(['Production'])
    })

    it('says where there is none', async () => {
        await open(withPlaces([]))

        expect(text()).toContain('No environment yet')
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
