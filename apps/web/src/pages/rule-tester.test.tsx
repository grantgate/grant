// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// "Tried on your releases" on the page of a rule, and when the server is asked for it.
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TestedRelease } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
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
/** Of the releases; the row for a typed tag is apart. */
const cells = () =>
    [...(tester()?.querySelectorAll('tbody tr:not(.tester__typed) td') ?? [])].map((each) => each.textContent)
const tagBox = () => main().querySelector('input[aria-label="Try a tag"]') as HTMLInputElement
const typedRow = () => tester()?.querySelector('.tester__typed')
/** The release the server makes of a typed tag. */
const made = (tag: string): TestedRelease => ({ ...release(['patch'], 'deploy'), id: null, tag })
/** The tags sent with the requests for releases. */
const samples = () =>
    (asked() as unknown as { releaseTypes: string[]; sample?: unknown }[])
        .filter((each) => each.releaseTypes.length)
        .map((each) => each.sample)
const enter = (field: HTMLElement) =>
    act(async () => {
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
const tryTag = async (tag: string) => {
    await focus(tagBox())
    await type(tagBox(), tag)
    await leaveBox(tagBox())
    await checked()
}
/** Refuses every request that has a sample, as the server does for a tag that is no release. */
const refusing = (code: string, detail: string) => {
    server.ruleTest = () => {
        const { sample } = asked().at(-1) as { sample?: unknown }
        return sample ? answer(422, { code, detail }) : tried([release(['patch'], 'deploy')])
    }
}
/** The requests for releases among those made. */
const forReleases = () =>
    asked().filter((each) => (each as { releaseTypes?: string[] }).releaseTypes?.length).length
const focus = async (field: HTMLElement) => act(async () => field.focus())
const leaveBox = async (field: HTMLElement) => act(async () => field.blur())

describe('a rule tried on the releases in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says the table and its marks in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(main().textContent).toContain('ลองกับ Release ของคุณ')
        expect(main().textContent).toContain('แนะนำ')
    })
})

describe('a rule tried on the releases in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says the marks of served releases, and a refusal, in Thai', async () => {
        await chooseLocale('th')
        serve()
        await open()
        await checked()
        expect(cells()).toEqual(['แนะนำ', 'เตือน'])

        refusing('release.ambiguous_type', 'Pass the type.')
        const thBox = main().querySelector('input[aria-label="ลอง Tag"]') as HTMLInputElement
        await focus(thBox)
        await type(thBox, 'v9.0.0')
        await act(async () => thBox.blur())
        await checked()
        expect(typedRow()?.textContent).toContain('Tag นี้ตรงกับ Release มากกว่าหนึ่งชนิด')
        expect(thBox.getAttribute('aria-invalid')).toBe('true')
    })
})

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

    it('tries a typed tag once its box is left, in the last row', async () => {
        server.ruleTest = () => tried([made('v9.0.0'), release(['patch'], 'deploy')])
        await open()
        await checked()
        const before = samples().length

        await focus(tagBox())
        await type(tagBox(), ' v9.0.0 ')
        await checked()
        expect(samples()).toHaveLength(before)

        await leaveBox(tagBox())
        await checked()

        expect(samples().at(-1)).toEqual({ tag: 'v9.0.0' })
        expect([...(tester()?.querySelectorAll('tbody tr') ?? [])].at(-1)).toBe(typedRow())
        expect(typedRow()?.textContent).toContain('Recommended')
        expect(typedRow()?.textContent).not.toContain('Trying')
    })

    it('tries it for Enter too, and drops it once the box is emptied', async () => {
        server.ruleTest = () => tried([release(['patch'], 'deploy')])
        await open()
        await checked()

        await focus(tagBox())
        await type(tagBox(), 'v9.0.0')
        await enter(tagBox())
        await checked()
        expect(samples().at(-1)).toEqual({ tag: 'v9.0.0' })

        await type(tagBox(), '')
        await enter(tagBox())
        await checked()

        expect(samples().at(-1)).toBeUndefined()
    })

    it('says in Thai what the server says of a tag that is no release, and what to do', async () => {
        const detail = 'nightly does not match any release type. Expected a tag like v*.'
        server.ruleTest = () => {
            const { sample } = asked().at(-1) as { sample?: unknown }
            const words = {
                message: [
                    { id: 'release.no_matching_type.any', params: { tag: 'nightly', sender: 'manual' } }
                ],
                hint: [{ id: 'release.no_matching_type.expected', params: { patterns: ['v*'] } }]
            }

            return sample
                ? answer(422, { code: 'release.no_matching_type', detail, words })
                : tried([release(['patch'], 'deploy')])
        }
        await open()
        await checked()

        await tryTag('nightly')
        await act(async () => void (await chooseLocale('th', false)))

        expect(typedRow()?.textContent).toContain(
            'nightly ไม่ตรงกับ Release type ไหนที่รับ Release ที่สร้างเอง ใช้ Tag ที่ตรงกับรูปแบบใดก็ได้ต่อไปนี้: v*'
        )
        expect(typedRow()?.textContent).not.toContain('Expected a tag')
        await act(async () => void (await chooseLocale('en', false)))
    })

    it('says in Thai a refusal of the typed tag that has a title and a detail', async () => {
        const detail = 'The patterns that match a tag are over what a configuration may have.'
        server.ruleTest = () => {
            const { sample } = asked().at(-1) as { sample?: unknown }

            return sample
                ? answer(422, {
                      code: 'config.invalid',
                      detail,
                      words: { id: 'config.invalid.sample_patterns' },
                      errors: [{ pointer: '/releaseTypes', code: 'CFG-409', message: 'Too many patterns.' }]
                  })
                : tried([release(['patch'], 'deploy')])
        }
        await open()
        await checked()

        await tryTag('nightly')
        await act(async () => void (await chooseLocale('th', false)))

        expect(typedRow()?.textContent).toContain('pattern ที่ใช้จับคู่ Tag เกินกว่าที่การตั้งค่าหนึ่งมีได้')
        expect(typedRow()?.textContent).not.toContain(detail)
        await act(async () => void (await chooseLocale('en', false)))
    })

    it('says in Thai why a sample failed where the page has no words of its own for it', async () => {
        const detail = 'No release type in this project takes releases from manual.'
        server.ruleTest = () => {
            const { sample } = asked().at(-1) as { sample?: unknown }
            const words = {
                message: [{ id: 'release.source_not_accepted.any', params: { sender: 'manual' } }]
            }

            return sample
                ? answer(422, { code: 'release.source_not_accepted', detail, words })
                : tried([release(['patch'], 'deploy')])
        }
        await open()
        await checked()

        await tryTag('nightly')
        await act(async () => void (await chooseLocale('th', false)))

        expect(main().textContent).toContain('ไม่มี Release type ในโปรเจกต์นี้ที่รับ Release ที่สร้างเอง')
        expect(main().textContent).not.toContain('No release type in this project')
        await act(async () => void (await chooseLocale('en', false)))
    })

    it('says why a tag is no release, and tries the rest all the same', async () => {
        refusing('release.no_matching_type', 'nightly does not match any release type.')
        await open()
        await checked()

        await tryTag('nightly')

        expect(samples().slice(-2)).toEqual([{ tag: 'nightly' }, undefined])
        expect(typedRow()?.textContent).toContain('nightly does not match any release type.')
        expect(tagBox().getAttribute('aria-invalid')).toBe('true')
        expect(cells()).toEqual(['Recommended', 'Warned'])
    })

    it.each([
        ['release.ambiguous_type', 'This tag fits more than one kind of release. Choose one of them.'],
        [
            'release.missing_fields',
            'fields that must be filled in, which cannot be done here. Announce the release with its fields first: it will then be in this table.'
        ]
    ])('words %s for this page', async (code, words) => {
        refusing(code, 'Pass the type.')
        await open()
        await checked()

        await tryTag('v9.0.0')

        expect(typedRow()?.textContent).toContain(words)
        expect(typedRow()?.textContent).not.toContain('Pass the type')
    })

    it('names the kind of release where there are several', async () => {
        const [first] = document_.releaseTypes
        serve()
        await open({ ...document_, releaseTypes: [first, { ...first, id: 'app', name: 'App' }] })
        await checked()

        await tryTag('v9.0.0')
        await choose(
            main().querySelector('[aria-label="Kind of release to try"]') as HTMLSelectElement,
            'app'
        )
        await checked()

        expect(samples().at(-1)).toEqual({ tag: 'v9.0.0', type: 'app' })
    })

    it('says that a typed tag could not be tried, and not that all is as shown', async () => {
        serve()
        await open()
        await checked()
        server.ruleTest = () => failing(500)

        await tryTag('v9.0.0')

        expect(page()).toContain('could not be checked')
        expect(typedRow()?.textContent).toContain('Not tried.')
    })

    it('has the row for a tag where there is no release yet', async () => {
        server.ruleTest = () => tried([])
        await open()
        await checked()

        expect(tester()?.textContent).toContain('There is no release of the kinds')
        expect(tagBox()).not.toBeNull()
    })

    it('takes no tag once the rule can no longer be changed here', async () => {
        serve()
        await open()
        await checked()

        server.draft = { ...draftAt(2, document_), status: 'pending_approval' }
        await refetchDraft()

        expect(tagBox().disabled).toBe(true)
    })

    it('goes back to the tag tried before while another answer is on its way', async () => {
        let deliver: ((answer: Response) => void) | undefined
        server.ruleTest = () => {
            const { sample } = asked().at(-1) as { sample?: { tag: string } }
            if (!sample || sample.tag === 'v1.0.0') return tried([made(sample?.tag ?? 'v1.0.0')])
            return new Promise<Response>((resolve) => {
                deliver = resolve
            })
        }
        await open()
        await checked()
        await tryTag('v1.0.0')
        await tryTag('v2.0.0')
        expect(samples().at(-1)).toEqual({ tag: 'v2.0.0' })

        await focus(tagBox())
        await type(tagBox(), 'v1.0.0')
        await leaveBox(tagBox())
        await act(async () => {
            deliver?.(tried([made('v2.0.0')]))
        })
        await checked()

        expect(samples().at(-1)).toEqual({ tag: 'v1.0.0' })
        expect(typedRow()?.textContent).toContain('Recommended')
        expect(typedRow()?.textContent).not.toContain('Trying')
    })

    it('does not show the result or refusal of the tag before while another is typed', async () => {
        server.ruleTest = () => {
            const { sample } = asked().at(-1) as { sample?: { tag: string } }

            return tried([sample ? made(sample.tag) : release(['patch'], 'deploy')])
        }
        await open()
        await checked()
        await tryTag('v1.0.0')
        expect(typedRow()?.textContent).toContain('Recommended')

        await focus(tagBox())
        await type(tagBox(), 'v2.0.0')
        expect(typedRow()?.textContent).not.toContain('Recommended')

        await leaveBox(tagBox())
        await checked()
        refusing('release.no_matching_type', 'nightly does not match any release type.')
        await focus(tagBox())
        await type(tagBox(), 'nightly')
        await leaveBox(tagBox())
        await checked()
        expect(tagBox().getAttribute('aria-invalid')).toBe('true')

        await focus(tagBox())
        await type(tagBox(), 'v3.0.0')
        expect(tagBox().getAttribute('aria-invalid')).toBeNull()
        expect(typedRow()?.textContent).not.toContain('nightly does not match')
    })

    it('drops a kind from the request once it is no longer in the draft', async () => {
        const [first] = document_.releaseTypes
        const two = { ...document_, releaseTypes: [first, { ...first, id: 'app', name: 'App' }] }
        serve()
        await open(two)
        await checked()
        await tryTag('v9.0.0')
        await choose(
            main().querySelector('[aria-label="Kind of release to try"]') as HTMLSelectElement,
            'app'
        )
        await checked()
        expect(samples().at(-1)).toEqual({ tag: 'v9.0.0', type: 'app' })

        server.draft = draftAt(2, { ...two, releaseTypes: [first] })
        await refetchDraft()
        await checked()

        expect(samples().at(-1)).toEqual({ tag: 'v9.0.0' })
        expect(tagBox().getAttribute('aria-invalid')).toBeNull()
    })

    it('keeps a tried tag current while an unrelated box has the focus', async () => {
        server.ruleTest = () => tried([made('v9.0.0')])
        await open()
        await checked()
        await tryTag('v9.0.0')
        expect(typedRow()?.textContent).toContain('Recommended')

        await tab('Expression')
        await focus(box('Expression'))
        expect(typedRow()?.textContent).toContain('Recommended')

        const before = samples().length
        await leaveBox(box('Expression'))
        await checked()
        expect(samples()).toHaveLength(before)
    })

    it('keeps the warnings and clash of an answer with no tag while a tag is typed', async () => {
        const other = { ...patch, id: 'other', name: 'The usual', then: { recommend: 'back' } }
        server.ruleTest = () =>
            answer(200, {
                rules: [{ ruleId: 'patch', problems: [] }],
                releases: [release(['patch', 'other'], 'deploy')],
                warnings: ['This project is archived.']
            })
        await open({ ...document_, rules: [patch, other] })
        await checked()
        expect(tester()?.textContent).toContain('This project is archived.')
        expect(tester()?.textContent).toContain('Two rules recommend something for v1.0.0')

        await focus(tagBox())
        await type(tagBox(), 'v9.0.0')

        expect(tester()?.textContent).toContain('This project is archived.')
        expect(tester()?.textContent).toContain('Two rules recommend something for v1.0.0')
    })

    it('does not keep warnings or the clash note of an earlier tag beside another', async () => {
        const other = { ...patch, id: 'other', name: 'The usual', then: { recommend: 'back' } }
        server.ruleTest = () =>
            answer(200, {
                rules: [{ ruleId: 'patch', problems: [] }],
                releases: [{ ...release(['patch', 'other'], 'deploy'), id: null, tag: 'v9.0.0' }],
                warnings: ['Be careful with v9']
            })
        await open({ ...document_, rules: [patch, other] })
        await checked()
        await tryTag('v9.0.0')
        expect(tester()?.textContent).toContain('Be careful with v9')
        expect(tester()?.textContent).toContain('Two rules recommend something for v9.0.0')

        server.ruleTest = () => failing(500)
        await tryTag('v1.0.0')

        expect(tester()?.textContent).not.toContain('Be careful with v9')
        expect(tester()?.textContent).not.toContain('Two rules recommend something for v9.0.0')
        expect(tester()?.textContent).toContain('As last tried, before the latest changes.')
    })

    it('says Trying only while the current tag is actually on its way', async () => {
        serve()
        await open()
        await checked()
        await focus(tagBox())
        await type(tagBox(), 'v9.0.0')
        await enter(tagBox())
        await settle()
        await tab('Expression')
        await focus(box('Expression'))
        await checked()

        expect(samples().at(-1)).toBeUndefined()
        expect(tester()?.textContent).toContain('The changes are tried once you leave the box.')
        expect(typedRow()?.textContent).not.toContain('Trying')
        expect(typedRow()?.textContent).toContain('Not tried.')

        server.ruleTest = () => failing(500)
        await leaveBox(box('Expression'))
        await checked()
        await tryTag('bad')
        expect(typedRow()?.textContent).toContain('Not tried.')

        let deliver: ((answer: Response) => void) | undefined
        server.ruleTest = () =>
            new Promise<Response>((resolve) => {
                deliver = resolve
            })
        await focus(tagBox())
        await type(tagBox(), 'v9.0.0')
        await leaveBox(tagBox())
        expect(typedRow()?.textContent).toContain('Trying…')
        expect(typedRow()?.textContent).not.toContain('Not tried.')

        await checked()
        await act(async () => {
            deliver?.(tried([made('v9.0.0')]))
        })
        await settle()
        expect(typedRow()?.textContent).toContain('Recommended')
    })

    it('asks without the tag only for a refusal of the tag, and says what a pattern needs', async () => {
        serve()
        await open()
        await checked()
        const before = asked().length
        server.ruleTest = () => answer(422, { code: 'config.invalid', detail: 'Cannot be read.' })
        await tryTag('v9.0.0')
        expect(asked()).toHaveLength(before + 1)
        expect(page()).toContain('Something else in the configuration cannot be read')

        server.ruleTest = () => {
            const { sample } = asked().at(-1) as { sample?: unknown }
            return sample
                ? answer(422, {
                      code: 'config.invalid',
                      detail: 'The patterns that match a tag are over what a configuration may have, so the sample was not made.',
                      errors: [{ code: 'CFG-409' }]
                  })
                : tried([release(['patch'], 'deploy')])
        }
        await tryTag('v1.0.0')
        expect(samples().slice(-2)).toEqual([{ tag: 'v1.0.0' }, undefined])
        expect(typedRow()?.textContent).toContain('The patterns that match a tag are over')
    })

    it('tries the same tag again when Enter is pressed after a failure', async () => {
        serve()
        await open()
        await checked()
        server.ruleTest = () => failing(500)
        await tryTag('v9.0.0')
        expect(typedRow()?.textContent).toContain('Not tried.')

        const before = asked().length
        server.ruleTest = () => tried([made('v9.0.0')])
        await focus(tagBox())
        await enter(tagBox())
        await checked()

        expect(asked()).toHaveLength(before + 1)
        expect(samples().at(-1)).toEqual({ tag: 'v9.0.0' })
        expect(typedRow()?.textContent).toContain('Recommended')
    })

    it('offers only kinds of release the server would take', async () => {
        const [first] = document_.releaseTypes
        serve()
        await open({
            ...document_,
            releaseTypes: [
                first,
                { ...first, id: 'app', name: 'App' },
                { ...first, id: 'Mobile App', name: 'Bad' }
            ]
        })
        await checked()

        const options = [...main().querySelectorAll('[aria-label="Kind of release to try"] option')].map(
            (each) => each.textContent
        )
        expect(options).toContain('App')
        expect(options).not.toContain('Bad')
    })

    it('clears a refusal by choosing a kind, and leaves nothing refused there', async () => {
        const [first] = document_.releaseTypes
        const two = { ...document_, releaseTypes: [first, { ...first, id: 'app', name: 'App' }] }
        server.ruleTest = () => {
            const { sample } = asked().at(-1) as { sample?: { tag: string; type?: string } }
            if (sample && !sample.type) {
                return answer(422, { code: 'release.ambiguous_type', detail: 'Choose one.' })
            }
            return tried([
                sample
                    ? { ...made(sample.tag), type: sample.type ?? 'release' }
                    : release(['patch'], 'deploy')
            ])
        }
        await open(two)
        await checked()
        await tryTag('v9.0.0')
        expect(typedRow()?.textContent).toContain('This tag fits more than one kind')
        expect(tagBox().getAttribute('aria-invalid')).toBe('true')

        await choose(
            main().querySelector('[aria-label="Kind of release to try"]') as HTMLSelectElement,
            'app'
        )
        await checked()

        expect(samples().at(-1)).toEqual({ tag: 'v9.0.0', type: 'app' })
        expect(typedRow()?.textContent).not.toContain('This tag fits more than one kind')
        expect(tagBox().getAttribute('aria-invalid')).toBeNull()
        expect(typedRow()?.textContent).toContain('Recommended')
    })

    it('says a tag could not be tried when the retry without it fails too', async () => {
        let first = true
        server.ruleTest = () => {
            if (first) {
                first = false
                return tried([release(['patch'], 'deploy')])
            }
            const { sample } = asked().at(-1) as { sample?: unknown }
            return sample
                ? answer(422, { code: 'release.no_matching_type', detail: 'nightly does not match.' })
                : failing(500)
        }
        await open()
        await checked()
        await tryTag('nightly')

        expect(samples().slice(-2)).toEqual([{ tag: 'nightly' }, undefined])
        expect(page()).toContain('could not be checked')
        expect(typedRow()?.textContent).toContain('Not tried.')
        expect(typedRow()?.textContent).not.toContain('nightly does not match')
    })

    it('asks once more for a change made while a test is on its way', async () => {
        serve()
        await open()
        await checked()
        let deliver: ((answer: Response) => void) | undefined
        let held = true
        server.ruleTest = () => {
            if (!held) return tried([release(['patch'], 'deploy')])
            held = false
            return new Promise<Response>((resolve) => {
                deliver = resolve
            })
        }

        await choose(control<HTMLSelectElement>('Recommend'), 'back')
        await waitInAct(() => vi.advanceTimersByTimeAsync(CHECK_AFTER_MS + 100))
        expect(forReleases()).toBe(2)

        await choose(control<HTMLSelectElement>('Recommend'), 'deploy')
        await act(async () => {
            deliver?.(tried([release(['patch'], 'deploy')]))
        })
        await settle()
        await waitInAct(() => vi.advanceTimersByTimeAsync(2 * CHECK_AFTER_MS + 100))
        await settle()

        expect(forReleases()).toBe(3)
    })

    it('changes nothing when Enter is pressed in the tag during a pause, then tries once it ends', async () => {
        serve()
        await open()
        await checked()
        let waiting = true
        server.ruleTest = () =>
            waiting
                ? answer(429, { code: 'rate_limited', detail: 'Too many.' }, { 'retry-after': '60' })
                : tried([made('nightly')])
        await tryTag('nightly')
        expect(page()).toContain('Checking is paused')
        expect(typedRow()?.textContent).toContain('Not tried.')
        const before = asked().length

        await focus(tagBox())
        await enter(tagBox())
        await settle()
        expect(asked()).toHaveLength(before)

        waiting = false
        await waitInAct(() => vi.advanceTimersByTimeAsync(61_000))
        await settle()
        expect(samples().at(-1)).toEqual({ tag: 'nightly' })
        expect(typedRow()?.textContent).toContain('Recommended')
    })

    it('does not keep a tag’s result after its check failed, and tries it again from Enter', async () => {
        server.ruleTest = () => tried([made('v9.0.0')])
        await open()
        await checked()
        await tryTag('v9.0.0')
        expect(typedRow()?.textContent).toContain('Recommended')

        server.ruleTest = () => failing(500)
        await choose(control<HTMLSelectElement>('Recommend'), 'back')
        await checked()
        expect(typedRow()?.textContent).not.toContain('Recommended')
        expect(typedRow()?.textContent).toContain('Not tried.')

        const back = { ...made('v9.0.0'), recommended: [{ environment: 'production', actionId: 'back' }] }
        server.ruleTest = () => tried([back])
        const before = asked().length
        await focus(tagBox())
        await enter(tagBox())
        await checked()
        expect(asked().length).toBeGreaterThan(before)
        expect(typedRow()?.textContent).toContain('Recommended')
    })

    it('hides the warnings and clash of a tag as soon as another is typed', async () => {
        const other = { ...patch, id: 'other', name: 'The usual', then: { recommend: 'back' } }
        server.ruleTest = () =>
            answer(200, {
                rules: [{ ruleId: 'patch', problems: [] }],
                releases: [{ ...release(['patch', 'other'], 'deploy'), id: null, tag: 'v9.0.0' }],
                warnings: ['Be careful with v9']
            })
        await open({ ...document_, rules: [patch, other] })
        await checked()
        await tryTag('v9.0.0')
        expect(tester()?.textContent).toContain('Be careful with v9')
        expect(tester()?.textContent).toContain('Two rules recommend something for v9.0.0')

        await focus(tagBox())
        await type(tagBox(), 'v1.0.0')

        expect(tester()?.textContent).not.toContain('Be careful with v9')
        expect(tester()?.textContent).not.toContain('Two rules recommend something for v9.0.0')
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
