// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// What the page of a rule asks the rule tester, and what it says of the answers.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    draftAt,
    press,
    refetchDraft,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'
import {
    answer,
    asked,
    box,
    control,
    document_,
    main,
    open,
    page,
    patch,
    published,
    tab
} from './rule.fixtures.tsx'
import { CHECK_AFTER_MS } from './rule-check.ts'

scriptedPages()

// However a test ends: the next one reads English.
afterEach(async () => {
    await chooseLocale('en', false)
})

/** Long enough for the pause after typing, and the answer. */
const checked = async (extra = 0) => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, CHECK_AFTER_MS + 100 + extra)))
    await settle()
}
const mistake = {
    code: 'CEL-101',
    severity: 'error',
    message: 'There is no `pach` on a version.',
    path: 'rules[0].when',
    pointer: ['rules', 0, 'when'],
    range: { start: 16, end: 20 }
}
const found = () =>
    answer(200, { rules: [{ ruleId: 'patch', problems: [mistake] }], releases: [], warnings: [] })
const wrong = { ...document_, rules: [{ ...patch, when: 'release.version.pach == 0' }] }

describe('the check of a rule', () => {
    it('asks what is wrong with the condition, and marks its place only in the text it is about', async () => {
        server.ruleTest = found
        await open(wrong)
        await checked()

        // Nothing is being typed as the page opens: the releases are asked about with the rest.
        expect(sent('POST', '/rules/test').at(-1)?.body).toMatchObject({ releaseTypes: ['release'] })
        expect(page()).toContain('There is no pach on a version.')
        expect(page()).toContain('Show in the text')
        // Said on a narrow screen too, where there is no box to mark it in.
        expect(main().querySelector('.phone-only')?.parentElement?.textContent).toContain('pach')

        await type(box('Expression'), 'release.version.pach == 1')

        // What was said of the text before is not said of this one before it is checked.
        expect(page()).not.toContain('There is no pach on a version.')
        expect(page()).not.toContain('Show in the text')

        await checked()

        expect(page()).toContain('There is no pach on a version.')
        expect(page()).toContain('Show in the text')
    })

    it('keeps a field’s problems while only the other field is edited', async () => {
        server.ruleTest = found
        await open(wrong)
        await checked()
        expect(page()).toContain('There is no pach on a version.')
        await act(async () => control('Reason, as people read it').focus())
        await type(control('Reason, as people read it'), 'A different reason.')

        expect(page()).toContain('There is no pach on a version.')
        expect(page()).toContain('Show in the text')
    })

    it('asks again after reverting to a text that was only checked while typing', async () => {
        server.ruleTest = () => {
            const last = asked().at(-1) as { document: { rules: { when?: string }[] } } | undefined
            const when = last?.document.rules[0]?.when
            return when?.includes('pach')
                ? found()
                : answer(200, { rules: [{ ruleId: 'patch', problems: [] }], releases: [], warnings: [] })
        }
        await open(wrong)
        await checked()
        await tab('Expression')
        await act(async () => box('Expression').focus())
        await type(box('Expression'), 'release.version.patch == 0')
        await checked()
        expect(page()).not.toContain('There is no pach on a version.')

        await type(box('Expression'), 'release.version.pach == 0')
        await act(async () => box('Expression').blur())
        await checked()

        expect(page()).toContain('There is no pach on a version.')
    })

    it('does not say a typing failure over the answer of the text written now', async () => {
        server.ruleTest = found
        await open(wrong)
        await checked()
        server.ruleTest = () => answer(500, { code: 'internal', detail: 'It broke.' })

        await tab('Expression')
        await act(async () => box('Expression').focus())
        await type(box('Expression'), 'release.version.patch == 0')
        await checked()
        expect(page()).toContain('could not be checked')

        await type(box('Expression'), 'release.version.pach == 0')
        await act(async () => box('Expression').blur())

        expect(page()).not.toContain('could not be checked')
        expect(page()).toContain('There is no pach on a version.')
    })

    it('drops what it said of an earlier text once the text there now cannot be checked', async () => {
        server.ruleTest = found
        await open(wrong)
        await checked()
        server.ruleTest = () => answer(500, { code: 'internal', detail: 'It broke.' })

        await type(box('Expression'), 'release.version.patch == 0')
        await checked()

        expect(page()).toContain('could not be checked. It broke.')
        expect(page()).not.toContain('There is no pach')
        expect(box('Expression').hasAttribute('aria-invalid')).toBe(false)
    })

    it('asks about rules that are not finished, on a copy with what they lack filled in', async () => {
        const bare = { id: 'patch', name: '', then: { recommend: undefined }, reason: '' }
        await open({ ...document_, rules: [bare, { ...patch, id: 'other', name: ' ' }] })
        await checked()

        expect(asked().at(-1)?.document.rules).toMatchObject([
            { name: '-', when: 'true', reason: '-', then: { warn: ['unfinished'] } },
            { name: '-', then: patch.then }
        ])
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('says of an empty condition what to write', async () => {
        await open({ ...document_, rules: [{ ...patch, when: '' }] })

        expect(page()).toContain('Add a condition, or choose every release.')
        await tab('Expression')
        expect(page()).toContain('Write the condition, or true for every release.')
    })

    it('waits out a test that is running, without a word of it', async () => {
        let times = 0
        server.ruleTest = () =>
            times++ === 0
                ? answer(429, { code: 'rate_limited', detail: 'Another test.' }, { 'retry-after': '1' })
                : found()
        await open()
        await checked()

        expect(page()).not.toContain('paused')
        await checked(200)

        expect(times).toBe(2)
        expect(page()).toContain('There is no pach on a version.')
    })

    it('says at once that checking is paused where the server asks for a long wait', async () => {
        server.ruleTest = () =>
            answer(429, { code: 'rate_limited', detail: 'Too many.' }, { 'retry-after': '60' })
        await open()
        await checked()

        expect(page()).toContain('Checking is paused')
        expect(page()).not.toContain('Check again')
        expect(asked()).toHaveLength(1)
    })

    it('asks again once what could not be read elsewhere is changed', async () => {
        server.ruleTest = () => answer(422, { code: 'config.invalid', detail: 'Cannot be read.' })
        await open()
        await checked()
        expect(page()).toContain('Something else in the configuration cannot be read')
        await checked()
        expect(asked()).toHaveLength(1)

        server.ruleTest = null
        await type(box('Name'), 'Another name')
        await checked()

        expect(asked()).toHaveLength(2)
        expect(page()).not.toContain('cannot be read')
    })

    // The finding it quotes is said as findings are: by its words, or else marked as the English it is.
    it('quotes what cannot be read in the language of the page', async () => {
        const first = { code: 'CFG-102', message: 'Missing required field' }
        let errors: object[] = [{ ...first, words: { id: 'CFG-102.required' } }]
        server.ruleTest = () => answer(422, { code: 'config.invalid', detail: 'No.', errors })
        await chooseLocale('th')
        await open()
        await checked()
        const english = () =>
            [...main().querySelectorAll('.fault [lang="en"]')].map((each) => each.textContent)

        expect(page()).toContain('เหตุผล ยังไม่ได้ใส่ค่าที่ต้องมี แก้ข้อผิดพลาด')
        expect(english()).toEqual([])

        errors = [first]
        await press('ตรวจหาปัญหาอีกครั้ง')
        await checked()

        expect(english()).toEqual(['Missing required field'])
    })

    it('checks again when asked', async () => {
        server.ruleTest = () => answer(500, { code: 'internal', detail: 'It broke.' })
        await open()
        await checked()

        server.ruleTest = null
        await press('Check again')
        await checked()

        expect(page()).not.toContain('could not be checked')
    })

    it('asks once more when a typing request in flight is for older text', async () => {
        server.ruleTest = () =>
            answer(200, { rules: [{ ruleId: 'patch', problems: [] }], releases: [], warnings: [] })
        await open()
        await checked()
        let calls = 0
        let deliver: ((answer: Response) => void) | undefined
        server.ruleTest = () => {
            calls += 1
            if (calls === 1) {
                return new Promise<Response>((resolve) => {
                    deliver = resolve
                })
            }
            return answer(200, {
                rules: [{ ruleId: 'patch', problems: [] }],
                releases: [],
                warnings: []
            })
        }
        await tab('Expression')
        await act(async () => box('Expression').focus())
        await type(box('Expression'), 'release.version.patch ==')
        await checked()
        expect(calls).toBe(1)

        await type(box('Expression'), 'release.version.patch == 1')
        await act(async () =>
            deliver?.(
                answer(200, {
                    rules: [{ ruleId: 'patch', problems: [] }],
                    releases: [],
                    warnings: []
                })
            )
        )
        await settle()
        await checked()

        const typed = asked().filter((each) => !(each as { releaseTypes?: string[] }).releaseTypes?.length)
        expect(typed.at(-1)?.document.rules[0]).toMatchObject({ when: 'release.version.patch == 1' })
    })

    it('does not ask again from Check again once the right to edit is gone', async () => {
        server.ruleTest = () => answer(500, { code: 'internal', detail: 'It broke.' })
        await open()
        await checked()
        expect(page()).toContain('Check again')

        server.draft = { ...draftAt(2, document_), status: 'pending_approval' }
        await refetchDraft()
        const before = sent('POST', '/rules/test').length
        expect(page()).not.toContain('Check again')
        expect(sent('POST', '/rules/test')).toHaveLength(before)
    })

    it('asks nothing for someone who may only look', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/rules/patch')
        await checked()

        expect(asked()).toEqual([])
    })
})
