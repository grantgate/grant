// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// "Tried on your releases" on the page of a rule, and when the server is asked for it.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { TestedRelease } from '../api.ts'
import { movedClock } from './conditions.fixtures.tsx'
import {
    draftAt,
    refetchDraft,
    render,
    scriptedPages,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'
import {
    answer,
    asked,
    box,
    choose,
    control,
    document_,
    main,
    open,
    page,
    patch,
    published,
    tab,
    tick
} from './rule.fixtures.tsx'
import { CHECK_AFTER_MS } from './rule-check.ts'

scriptedPages()
movedClock()

const checked = async () => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(CHECK_AFTER_MS + 100))
    await settle()
}
const all = ['production']
const release = (matched: string[], recommended: string): TestedRelease => ({
    id: 'r-1',
    tag: 'v1.0.0',
    type: 'release',
    rules: ['patch', 'other'].map((ruleId) => ({
        ruleId,
        judged: [
            {
                result: matched.includes(ruleId) ? 'matched' : 'not_matched',
                environments: all,
                code: null,
                failed: null
            }
        ]
    })),
    recommended: [{ environment: 'production', actionId: recommended }],
    places: [
        {
            environment: 'production',
            offered: ['deploy', 'back'],
            recommendedBy: matched[0] ?? null,
            // A later rule that matched too recommends something else.
            passed: matched
                .slice(1)
                .map((ruleId) => ({ ruleId, reason: 'outranked' as const, by: matched[0] ?? null }))
        }
    ],
    unreadable: []
})
const tried = (releases: TestedRelease[], problems: unknown[] = []) =>
    answer(200, { rules: [{ ruleId: 'patch', problems }], releases, warnings: [] })
const serve = (matched = ['patch'], recommended = 'deploy') => {
    server.ruleTest = () => tried([release(matched, recommended)])
}
const tester = () => main().querySelector('.tester')
const cells = () => [...(tester()?.querySelectorAll('tbody td') ?? [])].map((each) => each.textContent)
/** The requests for releases among those made. */
const forReleases = () =>
    asked().filter((each) => (each as { releaseTypes?: string[] }).releaseTypes?.length).length
const focus = async (field: HTMLElement) => act(async () => field.focus())
const leaveBox = async (field: HTMLElement) => act(async () => field.blur())

describe('a rule tried on the releases', () => {
    it('says what the rule does to each button of the latest releases', async () => {
        serve()
        await open()
        await checked()

        expect(tester()?.textContent).toContain('Tried on your releases')
        expect(tester()?.querySelector('tbody th')?.textContent).toBe('v1.0.0')
        expect(cells()).toEqual(['Recommended', 'Warned'])
        expect(forReleases()).toBe(1)
        expect(asked()).toHaveLength(1)
    })

    it('asks only what is wrong while a text is typed, and tries it once the box is left', async () => {
        serve()
        await open()
        await checked()
        await tab('Expression')
        await focus(box('Expression'))
        await type(box('Expression'), 'release.version.patch == 1')
        await checked()

        expect(asked()).toHaveLength(2)
        expect(forReleases()).toBe(1)
        expect(tester()?.textContent).toContain('The changes are tried once you leave the box.')
        expect(cells()).toEqual(['Recommended', 'Warned'])

        await leaveBox(box('Expression'))
        await checked()

        expect(forReleases()).toBe(2)
        expect(tester()?.textContent).not.toContain('the box.')
    })

    it('tries again at once for what is chosen', async () => {
        serve()
        await open()
        await checked()

        await choose(control<HTMLSelectElement>('Recommend'), 'back')
        await checked()

        expect(forReleases()).toBe(2)
        expect(asked().at(-1)?.document.rules[0]).toMatchObject({ then: { recommend: 'back' } })
    })

    it('says which rule wins where two recommend, with the way to their order', async () => {
        const other = { ...patch, id: 'other', name: 'The usual', then: { recommend: 'back' } }
        serve(['patch', 'other'])
        await open({ ...document_, rules: [patch, other] })
        await checked()

        expect(tester()?.textContent).toContain('Two rules recommend something for v1.0.0')
        expect(tester()?.textContent).toContain('The higher one wins, and that is this one.')
        expect(tester()?.querySelector('a')?.getAttribute('href')).toBe('/projects/web/configure/rules')
    })

    it('keeps the pause and the last releases, without the earlier text’s problems', async () => {
        const wrong = {
            code: 'CEL-101',
            severity: 'error',
            message: 'There is no `pach` on a version.',
            path: 'rules[0].when',
            pointer: ['rules', 0, 'when']
        }
        server.ruleTest = () => tried([], [wrong])
        await open({ ...document_, rules: [{ ...patch, when: 'release.version.pach == 0' }] })
        await checked()
        server.ruleTest = () =>
            answer(429, { code: 'rate_limited', detail: 'Too many.' }, { 'retry-after': '60' })

        await type(box('Expression'), 'release.version.pach == 1')
        await checked()

        expect(page()).toContain('Checking is paused')
        expect(page()).not.toContain('There is no pach on a version.')
        expect(tester()?.textContent).toContain('As last tried, before the latest changes.')
    })

    const failing = (status: number, after = {}) =>
        answer(status, { code: status === 429 ? 'rate_limited' : 'internal', detail: 'It broke.' }, after)

    it.each([
        ['the server is too busy', () => failing(429, { 'retry-after': '60' })],
        ['the network drops it', () => failing(500)]
    ])('tries again once a box has been left, where %s the first time', async (_, refusal) => {
        server.ruleTest = refusal
        await open()
        await checked()
        serve()
        await tab('Expression')

        // In the box while the wait runs out, and out of it after: what was asked meanwhile had no releases.
        await focus(box('Expression'))
        await waitInAct(() => vi.advanceTimersByTimeAsync(61_000))
        await checked()
        await leaveBox(box('Expression'))
        await checked()

        expect(cells()).toEqual(['Recommended', 'Warned'])
    })

    it('asks for the releases of the kinds the rule looks at', async () => {
        const [first] = document_.releaseTypes
        const kinds = [first, { ...first, id: 'app', name: 'App' }]
        serve()

        await open({
            ...document_,
            releaseTypes: kinds,
            rules: [{ ...patch, appliesTo: { releaseTypes: ['app'], environments: [] } }]
        })
        await checked()
        expect(asked().at(-1)).toMatchObject({ releaseTypes: ['app'] })

        await tick('Release')
        await tick('App')
        await checked()
        expect(asked().at(-1)).toMatchObject({ releaseTypes: ['release'] })
        await tick('Release')
        await checked()
        expect(asked().at(-1)).toMatchObject({ releaseTypes: ['release', 'app'] })
    })

    it('says that changes are tried once the box is left, where nothing is on its way', async () => {
        serve()
        await open()
        await checked()
        await tab('Expression')

        await focus(box('Expression'))
        await type(box('Expression'), 'release.version.patch == 1')

        expect(tester()?.textContent).toContain('The changes are tried once you leave the box.')
        expect(tester()?.textContent).not.toContain('Trying the changes')
    })

    it('says that changes are not tried once they can no longer be made here', async () => {
        serve()
        await open()
        await checked()

        const changed = { ...document_, rules: [{ ...patch, when: 'release.version.patch == 3' }] }
        server.draft = { ...draftAt(2, changed), status: 'pending_approval' }
        await refetchDraft()
        await checked()

        expect(tester()?.textContent).toContain('while the rule cannot be changed')
        expect(tester()?.textContent).not.toContain('Trying the changes')
    })

    it('says that the releases could not be tried where the first try fails', async () => {
        server.ruleTest = () => failing(500)

        await open()
        await checked()

        expect(tester()?.textContent).toContain('The releases could not be tried.')
    })

    it('names no kind of release the server would refuse before reading the document', async () => {
        const [first] = document_.releaseTypes
        serve()

        await open({ ...document_, releaseTypes: [first, { ...first, id: 'Mobile App', name: 'App' }] })
        await checked()

        expect(asked().at(-1)).toMatchObject({ releaseTypes: ['release'] })
    })

    it('tries what a box held back once it is disabled under the focus', async () => {
        serve()
        await open()
        await checked()
        await focus(control('Name'))

        server.draft = { ...draftAt(2, document_), status: 'pending_approval' }
        await refetchDraft()
        const changed = { ...document_, rules: [{ ...patch, when: 'release.version.patch == 3' }] }
        server.draft = draftAt(3, changed)
        await refetchDraft()
        await checked()

        expect(forReleases()).toBe(2)
    })

    it('tries what a box held back once it is taken away under the focus', async () => {
        serve()
        await open()
        await checked()
        const value = [...main().querySelectorAll<HTMLInputElement>('.ruleform input')].find(
            (each) => each.value === '0'
        )
        if (!value) throw new Error('no value box')
        await focus(value)

        const changed = { ...document_, rules: [{ ...patch, when: 'release.version.patch + 1 > 0' }] }
        server.draft = draftAt(2, changed)
        await refetchDraft()
        await checked()

        expect(value.isConnected).toBe(false)
        expect(forReleases()).toBe(2)
    })

    it('drops the note of a failed try once what is written is what was last tried', async () => {
        serve()
        await open()
        await checked()
        server.ruleTest = () => failing(500)

        await choose(control<HTMLSelectElement>('Recommend'), 'back')
        await checked()
        expect(page()).toContain('could not be checked')
        await choose(control<HTMLSelectElement>('Recommend'), 'deploy')
        await checked()

        expect(page()).not.toContain('could not be checked')
        expect(tester()?.textContent).not.toContain('before the latest changes')
    })

    it('says that the releases are tried once the box is left, where none has been yet', async () => {
        serve()
        await open()

        await focus(control('Name'))
        await checked()

        expect(tester()?.textContent).toContain('once you leave the box')
        expect(tester()?.textContent).not.toContain('Trying')
    })

    it('does not keep the mistake of an earlier text once it has stopped asking', async () => {
        const wrong = {
            code: 'CEL-101',
            severity: 'error',
            message: 'There is no `pach` on a version.',
            path: 'rules[0].when',
            pointer: ['rules', 0, 'when']
        }
        server.ruleTest = () => tried([], [wrong])
        await open({ ...document_, rules: [{ ...patch, when: 'release.version.pach == 0' }] })
        await checked()
        server.ruleTest = () => failing(429, { 'retry-after': '5' })

        await type(box('Expression'), 'release.version.patch == 0')
        await checked()
        await waitInAct(() => vi.advanceTimersByTimeAsync(30_000))
        await settle()

        expect(page()).toContain('could not be checked')
        expect(page()).not.toContain('There is no pach')
    })

    it('shows what came with the releases once what was tried is written again', async () => {
        serve()
        await open()
        await checked()
        await tab('Expression')
        await focus(box('Expression'))
        const wrong = {
            code: 'CEL-101',
            severity: 'error',
            message: 'There is no `pach` on a version.',
            path: 'rules[0].when',
            pointer: ['rules', 0, 'when']
        }
        server.ruleTest = () => tried([], [wrong])
        await type(box('Expression'), 'release.version.pach == 0')
        await checked()
        expect(page()).toContain('There is no pach')

        server.ruleTest = () => failing(500)
        await type(box('Expression'), patch.when)
        await checked()

        expect(page()).not.toContain('There is no pach')
        expect(cells()).toEqual(['Recommended', 'Warned'])
    })

    it('does not ask again for a choice that was undone', async () => {
        serve()
        await open()
        await checked()

        await choose(control<HTMLSelectElement>('Recommend'), '')
        await choose(control<HTMLSelectElement>('Recommend'), 'deploy')
        await checked()

        expect(forReleases()).toBe(1)
        expect(tester()?.textContent).not.toContain('Trying')
    })

    it('is not there for someone who may only look', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/rules/patch')
        await checked()

        expect(tester()).toBeNull()
        expect(asked()).toEqual([])
    })
})
