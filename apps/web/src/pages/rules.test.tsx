// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The list of a project's rules (04 §11.1) against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Judged, TestedRelease } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { DraftSaver } from '../draft-saver.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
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
import { answer } from './rule.fixtures.tsx'
import { CHECK_AFTER_MS } from './rule-check.ts'

scriptedPages()
movedClock()

// However a test ends: the next one reads English.
afterEach(async () => {
    await chooseLocale('en', false)
})

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const actions = [
    {
        id: 'deploy',
        label: 'Deploy',
        availability: { releaseTypes: ['release'], environments: ['production'] },
        executor: { kind: 'manual.checklist' }
    }
]
const rule = (id: string, name: string, over: Record<string, unknown> = {}) => ({
    id,
    name,
    when: 'release.version.patch == 0',
    then: { recommend: 'deploy' },
    reason: `Why ${name}.`,
    ...over
})
const patch = rule('patch', 'Patch releases')
const careful = rule('careful', 'Careful at night', {
    when: 'timeOfDay(now, "UTC") > "20:00"',
    then: { warn: ['deploy'] }
})
const last = rule('last', 'Everything else', { when: 'true' })
const document_ = { ...starter, actions, rules: [patch, careful, last] }
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
const open = async (document: unknown = document_) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/rules')
}

const rows = () => [...window.document.querySelectorAll('.rulerow')]
const names = () => rows().map((row) => row.querySelector('h2')?.textContent)
const row = (name: string) =>
    rows().find((each) => each.querySelector('h2')?.textContent === name)?.textContent ?? ''
const button = (label: string) =>
    window.document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const press = async (target: HTMLButtonElement | null | undefined) => {
    if (!target) throw new Error(`No such button in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const inDialog = (label: string) =>
    press(
        [...(window.document.querySelector('dialog')?.querySelectorAll('button') ?? [])].find(
            (each) => each.textContent === label
        )
    )
const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { rules: { id: string }[] } } | undefined)?.document
        .rules
const said = () => window.document.querySelector('[role="status"].sr-only')?.textContent
const page = () => window.document.querySelector('main')?.textContent ?? ''
const checked = async () => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(CHECK_AFTER_MS + 100))
    await settle()
}
const tests = () =>
    sent('POST', '/rules/test').map(
        (request) => request.body as { document: { rules: { id: string }[] }; releaseTypes: string[] }
    )
const judged = (result: Judged['result'], more: Partial<Judged> = {}): Judged => ({
    result,
    environments: ['production'],
    code: null,
    failed: null,
    ...more
})
/** One release of the default document's three rules, in their order: patch, careful, last. */
const release = (
    tag: string,
    results: Array<Judged['result'] | null> | null,
    more: Partial<TestedRelease> = {}
): TestedRelease => ({
    id: tag,
    tag,
    type: 'release',
    rules:
        results === null
            ? null
            : ['patch', 'careful', 'last'].map((ruleId, at) => {
                  const result = results[at] ?? null

                  return { ruleId, judged: result === null ? [] : [judged(result)] }
              }),
    recommended: [],
    unreadable: [],
    ...more
})
const tested = (releases: TestedRelease[]) =>
    answer(200, {
        rules: [patch, careful, last].map((each) => ({ ruleId: each.id, problems: [] })),
        releases,
        warnings: []
    })
/** The release's recommendation in production is shown for this rule. */
const showing = (by: string): Partial<TestedRelease> => ({
    recommended: [{ environment: 'production', actionId: 'deploy' }],
    places: [
        {
            environment: 'production',
            offered: ['deploy'],
            recommendedBy: by,
            passed: []
        }
    ]
})

describe('the list of rules', () => {
    it('lists them in the order that decides, each as a sentence with its reason', async () => {
        await open()

        expect(names()).toEqual(['Patch releases', 'Careful at night', 'Everything else'])
        expect(row('Patch releases')).toContain('When patch is 0, recommend Deploy.')
        expect(row('Patch releases')).toContain('“Why Patch releases.”')
        expect(row('Careful at night')).toContain('When timeOfDay(now, "UTC") > "20:00", warn on Deploy.')
        expect(row('Everything else')).toContain('On every release, recommend Deploy.')
        expect(page()).toContain('the first rule that matches and recommends decides, for each environment')
        expect(page()).toContain('Where its action cannot be run there, nothing is recommended.')
    })

    it('marks what is not as published, and counts what is wrong', async () => {
        published({ ...document_, rules: [patch, { ...careful, reason: 'Before.' }] })
        await open({ ...document_, rules: [patch, careful, rule('new', 'Unfinished', { reason: '' })] })

        expect(row('Patch releases')).not.toContain('New')
        expect(row('Careful at night')).toContain('Changed')
        expect(row('Unfinished')).toContain('New')
        expect(row('Unfinished')).toContain('1 to fix')
    })

    it('moves a rule, keeps the keyboard on it and says where it went', async () => {
        await open()

        expect(button('Move Patch releases up')?.disabled).toBe(true)
        expect(button('Move Everything else down')?.disabled).toBe(true)

        await press(button('Move Everything else up'))

        expect(names()).toEqual(['Patch releases', 'Everything else', 'Careful at night'])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Move Everything else up')
        expect(said()).toBe('Moved Everything else to position 2.')
        expect(saved()?.map(({ id }) => id)).toEqual(['patch', 'last', 'careful'])

        await press(button('Move Everything else up'))

        // At the top, the button that was pressed is off.
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Move Everything else down')
        expect(said()).toBe('Moved Everything else to position 1.')
    })

    it('shows an expression with an inherited name without throwing', async () => {
        const held = { when: 'constructor == "x"', then: { disable: ['deploy'] } }
        await open({ ...starter, actions, rules: [rule('held', 'Held', held)] })

        expect(row('Held')).toContain('constructor == "x"')
    })

    it('says a second line where a missing value would hold a button back', async () => {
        const held = { when: 'release.version.patch > 0', then: { disable: ['deploy'] } }
        await open({ ...starter, actions, rules: [rule('held', 'Held', held)] })

        expect(row('Held')).toContain('Also where there is no version: the condition cannot be judged there.')
    })

    it('does not say a rule moved that the draft did not take', async () => {
        await open()
        const refusing = vi.spyOn(DraftSaver.prototype, 'edit').mockReturnValue('draft.readingAgain')

        await press(button('Move Everything else up'))
        refusing.mockRestore()

        expect(page()).toContain('The draft is being read again.')
        expect(said()).toBe('')
        expect(names()).toEqual(['Patch releases', 'Careful at night', 'Everything else'])
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('offers nothing to change to someone who may only look', async () => {
        server.permissions = []
        published(document_)
        await render('/projects/web/configure/rules')

        expect(names()).toHaveLength(3)
        expect(rows().flatMap((each) => [...each.querySelectorAll('button')])).toEqual([])
        expect(page()).not.toContain('A rule is written')
        expect(page()).not.toContain('wider window')
    })

    it('asks before deleting, and keeps the keyboard in the list', async () => {
        await open()
        await press(button('Delete Careful at night'))
        expect(window.document.querySelector('dialog')?.textContent).toContain('Delete “Careful at night”?')

        await inDialog('Cancel')
        expect(names()).toHaveLength(3)
        expect(sent('PUT', '/draft')).toEqual([])

        await press(button('Delete Careful at night'))
        await inDialog('Delete')

        expect(names()).toEqual(['Patch releases', 'Everything else'])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Delete Everything else')
        expect(saved()?.map(({ id }) => id)).toEqual(['patch', 'last'])
    })

    it('says what rules are for when there is none', async () => {
        await open(starter)

        expect(page()).toContain('No rule yet')
        expect(rows()).toEqual([])
    })

    it('does not show as none what it cannot read', async () => {
        await open({ ...starter, rules: { patch } })

        expect(page()).toContain('The rules in the draft are not a list the builder can show.')
        expect(page()).not.toContain('No rule yet')
    })
})

describe('a rule started from “Not yet successful in …”', () => {
    const places = [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production' }
    ]
    const both = {
        ...actions[0],
        availability: { releaseTypes: ['release'], environments: ['staging', 'production'] }
    }
    const smoke = { ...both, id: 'smoke', label: 'Smoke test', deploys: false }
    const dialog = () => window.document.querySelector('dialog') as HTMLDialogElement
    const box = (words: string) =>
        [...dialog().querySelectorAll('label')]
            .find((each) => each.textContent === words)
            ?.querySelector('input') as HTMLInputElement | undefined
    const click = async (words: string) => {
        await act(async () => box(words)?.click())
        await settle()
    }
    const started = async (environments: object[], start: string) => {
        await open({ ...starter, environments, actions: [both, smoke], rules: [] })
        await press(
            [...window.document.querySelectorAll('button')].find((each) => each.textContent === 'New rule')
        )
        await type(dialog().querySelector('input') as HTMLInputElement, 'Staging first')
        await click(start)
    }
    const gate = {
        id: 'staging-first',
        name: 'Staging first',
        when: 'release.deployments.staging.status != "succeeded"',
        appliesTo: { environments: ['production'] },
        then: { disable: ['deploy'] },
        reason: ''
    }

    it('holds back the environments after it, and says why it stays open itself', async () => {
        await started(places, 'Not yet successful in Staging')

        // Nothing comes after the last one.
        expect(box('Not yet successful in Production')).toBeUndefined()
        expect(box('Production')?.checked).toBe(true)
        expect(box('Staging')).toBeUndefined()
        expect(dialog().textContent).toContain('Staging itself stays open')
        // What only tests or notifies does not count, and is not named.
        expect(dialog().textContent).toContain('Counts there: Deploy. One that only tests')

        await inDialog('Create')

        expect(saved()).toEqual([gate])
    })

    it('says where nothing counts, as the rule would then never let go', async () => {
        const only = { ...both, availability: { ...both.availability, environments: ['production'] } }
        await open({ ...starter, environments: places, actions: [only], rules: [] })
        await press(
            [...window.document.querySelectorAll('button')].find((each) => each.textContent === 'New rule')
        )
        await click('Not yet successful in Staging')

        expect(dialog().textContent).toContain('no action deploys to Staging')
    })

    it('leaves the choice to the person where the order does not say which comes first', async () => {
        const tied = places.map((place) => ({ ...place, order: 1 }))
        await started(tied, 'Not yet successful in Staging')

        expect(box('Not yet successful in Production')).toBeDefined()
        expect(box('Production')?.checked).toBe(false)
        expect(dialog().textContent).toContain('does not say which come after Staging')

        await inDialog('Create')
        expect(dialog().textContent).toContain('Choose at least one environment to hold back.')
        expect(sent('PUT', '/draft')).toEqual([])

        await click('Production')
        await inDialog('Create')

        expect(saved()).toEqual([gate])
    })
})

describe('the rules page in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says the list, a sentence and a paused check in Thai', async () => {
        await chooseLocale('th')
        server.ruleTest = () =>
            answer(429, { code: 'rate_limited', detail: 'Too many.' }, { 'retry-after': '60' })
        await open()
        await checked()

        expect(window.document.querySelector('h1')?.textContent).toBe('Rules')
        expect(page()).toContain('กำหนดว่า Grant จะบอกอะไรเกี่ยวกับปุ่ม')
        expect(row('Patch releases')).toContain('เมื่อ เลข patch เป็น 0 แนะนำ Deploy')
        expect(page()).toContain('หยุดตรวจชั่วคราว')
    })

    it('says why a test failed in Thai, and marks what has no Thai as English', async () => {
        await chooseLocale('th')
        const detail = 'Something went wrong on the server. Give your administrator the request id r-1.'
        const words = { id: 'internal', params: { requestId: 'r-1' } }
        server.ruleTest = () => answer(500, { code: 'internal', detail, words })
        await open()
        await checked()

        expect(page()).toContain('เซิร์ฟเวอร์เกิดข้อผิดพลาด')
        expect(page()).not.toContain(detail)
        expect(window.document.querySelector('main [lang="en"]')).toBeNull()

        server.ruleTest = () => answer(500, { code: 'internal', detail: 'It broke.' })
        const again = [...window.document.querySelectorAll('button')].find(
            (each) => each.textContent === 'ตรวจหาปัญหาอีกครั้ง'
        )
        await press(again)
        await checked()

        expect(window.document.querySelector('main [lang="en"]')?.textContent).toBe('It broke.')
    })

    it('says the warnings of a test in Thai, one without words marked as English', async () => {
        await chooseLocale('th')
        server.ruleTest = () =>
            answer(200, {
                rules: [],
                releases: [],
                warnings: ['The project is archived.', 'Something new.'],
                warningWords: [{ id: 'project.archived.rules_test' }, null]
            })
        await open()
        await checked()

        expect(page()).toContain('โปรเจกต์นี้ Archive อยู่')
        expect(page()).not.toContain('The project is archived.')
        expect(window.document.querySelector('main [lang="en"]')?.textContent).toBe('Something new.')
    })

    it('re-translates a rule sentence after a language switch', async () => {
        await chooseLocale('en', false)
        await open()
        expect(row('Patch releases')).toContain('When patch is 0, recommend Deploy.')

        await chooseLocale('th', false)
        await settle()

        expect(row('Patch releases')).toContain('เมื่อ เลข patch เป็น 0 แนะนำ Deploy')
    })

    it('says the new-rule dialog in Thai and keeps it through a switch', async () => {
        await chooseLocale('th')
        await open()
        const newRule = [...window.document.querySelectorAll('button')].find(
            (each) => each.textContent === 'Rule ใหม่'
        )
        await press(newRule)

        const dialog = window.document.querySelector('dialog')?.textContent
        expect(dialog).toContain('เริ่มจาก')
        expect(dialog).toContain('Rule ว่าง')
        await chooseLocale('en')
        await settle()
        const dialogEn = window.document.querySelector('dialog')?.textContent
        expect(dialogEn).toContain('Start from')
        expect(dialogEn).toContain('An empty rule')
    })
})

describe('what each rule does on the latest releases', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('shows a count for each rule from one test of all of them', async () => {
        server.ruleTest = () =>
            tested([
                release('v1', ['matched', 'matched', 'not_matched'], showing('patch')),
                release('v2', ['matched', 'not_matched', 'not_matched'], showing('patch')),
                release('v3', ['not_matched', 'matched', 'not_matched'])
            ])
        await open()
        await checked()

        expect(tests()).toHaveLength(1)
        expect(tests()[0]?.releaseTypes).toEqual(['release'])
        expect(tests()[0]?.document.rules.map(({ id }) => id)).toEqual(['patch', 'careful', 'last'])
        expect(row('Patch releases')).toContain('Recommends on 2 of the last 3 releases')
        expect(row('Careful at night')).toContain('Matches 2 of the last 3 releases')
        expect(row('Everything else')).toContain('Recommends on 0 of the last 3 releases')
    })

    it('draws both numbers of the hits line in Thai', async () => {
        await chooseLocale('th')
        server.ruleTest = () =>
            tested([
                release('v1', ['matched', 'matched', 'not_matched'], showing('patch')),
                release('v2', ['matched', 'not_matched', 'not_matched'], showing('patch')),
                release('v3', ['not_matched', 'matched', 'not_matched'])
            ])
        await open()
        await checked()

        expect(row('Patch releases')).toContain('แนะนำ 2 จาก Release ล่าสุด 3 รายการ')
        expect(row('Careful at night')).toContain('ตรงเงื่อนไข 2 จาก Release ล่าสุด 3 รายการ')
    })

    it('says how many it matched where another rule has the recommendation', async () => {
        server.ruleTest = () =>
            tested([
                release('v1', ['matched', 'not_matched', 'not_matched'], showing('patch')),
                release('v2', ['matched', 'not_matched', 'not_matched']),
                release('v3', ['matched', 'not_matched', 'not_matched'])
            ])
        await open()
        await checked()

        expect(row('Patch releases')).toContain('Recommends on 1 of the last 3 releases; matches 3')
    })

    it('asks once more after edits settle, and never for focus', async () => {
        server.ruleTest = () => tested([release('v1', ['matched', 'not_matched', 'not_matched'])])
        await open()
        await checked()
        expect(tests()).toHaveLength(1)

        await act(async () => {
            ;(window.document.querySelector('.rulerow h2 a') as HTMLElement).focus()
        })
        await checked()
        expect(tests()).toHaveLength(1)

        await press(button('Move Everything else up'))
        await press(button('Move Everything else up'))
        await checked()

        expect(tests()).toHaveLength(2)
        expect(tests()[1]?.document.rules.map(({ id }) => id)).toEqual(['last', 'patch', 'careful'])
    })

    it('says where a rule was not judged instead of counting it as not matching', async () => {
        server.ruleTest = () =>
            tested([
                release('v1', ['matched', 'not_judged', 'not_matched']),
                release('v2', null),
                release('v3', ['not_matched', 'matched', 'matched'])
            ])
        await open()
        await checked()

        expect(row('Patch releases')).toContain(
            'Recommends on 0 of the last 3 releases; matches 1; not judged on 1'
        )
        expect(row('Careful at night')).toContain('Matches 1 of the last 3 releases; not judged on 2')
        expect(row('Everything else')).toContain(
            'Recommends on 0 of the last 3 releases; matches 1; not judged on 1'
        )
    })

    it('asks again after the list loses and regains a rule during a short wait', async () => {
        const one = { ...document_, rules: [patch] }
        server.ruleTest = () =>
            answer(429, { code: 'rate_limited', detail: 'Another test.' }, { 'retry-after': '1' })
        await open(one)
        await checked()
        expect(tests()).toHaveLength(1)

        server.draft = draftAt(2, { ...starter, actions, rules: [] })
        await refetchDraft()
        await waitInAct(() => vi.advanceTimersByTimeAsync(1200))
        await settle()

        server.ruleTest = () =>
            answer(200, {
                rules: [{ ruleId: 'patch', problems: [] }],
                releases: [],
                warnings: []
            })
        server.draft = draftAt(3, one)
        await refetchDraft()
        await checked()

        expect(tests()).toHaveLength(2)
        expect(page()).not.toContain('Trying the latest changes')
    })

    it('says one quiet line and no 0 of 0 where there is no release', async () => {
        server.ruleTest = () => tested([])
        await open()
        await checked()

        expect(page()).toContain('No releases of the kinds these rules look at yet.')
        expect(page().split('No releases of the kinds these rules look at yet.')).toHaveLength(2)
        expect(page()).not.toContain('0 of 0')
        expect(
            [...window.document.querySelectorAll('.rulerow__hits')].map((each) => each.textContent)
        ).toEqual(['', '', ''])
    })

    it('does not show the counts of an older document while the next answer is on its way', async () => {
        const older = [
            release('v1', ['matched', 'not_matched', 'not_matched']),
            release('v2', ['matched', 'not_matched', 'not_matched'])
        ]
        const newer = [
            release('v1', ['matched', 'not_matched', 'not_matched']),
            release('v2', ['not_matched', 'not_matched', 'not_matched'])
        ]
        let deliver: ((answer: Response) => void) | undefined
        server.ruleTest = () => {
            if (tests().length === 1) return tested(older)
            return new Promise<Response>((resolve) => {
                deliver = resolve
            })
        }
        await open()
        await checked()
        expect(row('Patch releases')).toContain('Recommends on 0 of the last 2 releases; matches 2')

        await press(button('Move Everything else up'))
        expect(page()).not.toContain('Recommends on 0 of the last 2 releases; matches 2')
        expect(page()).toContain('Trying the latest changes…')
        // The place for each count stays, empty, while the answer is of the old document.
        expect(
            [...window.document.querySelectorAll('.rulerow__hits')].map((each) => each.textContent)
        ).toEqual(['', '', ''])

        await checked()
        expect(tests()).toHaveLength(2)
        expect(page()).not.toContain('Recommends on 0 of the last 2 releases; matches 2')
        expect(page()).toContain('Trying the latest changes…')

        await act(async () => {
            deliver?.(tested(newer))
        })
        await settle()

        expect(row('Patch releases')).toContain('Recommends on 0 of the last 2 releases; matches 1')
        expect(page()).not.toContain('Trying the latest changes…')
    })

    it.each([
        [
            'the server takes no more tests a minute',
            () => answer(429, { code: 'rate_limited', detail: 'Too many.' }, { 'retry-after': '60' }),
            'Checking is paused',
            false
        ],
        [
            'the call fails',
            () => answer(500, { code: 'internal', detail: 'It broke.' }),
            'The rules could not be tried. It broke.',
            true
        ]
    ])('says once that %s, and keeps the list usable', async (_, refusal, words, retry) => {
        server.ruleTest = refusal
        await open()
        await checked()

        expect(page().split(words)).toHaveLength(2)
        expect(rows()).toHaveLength(3)
        expect(rows().every((each) => !(each.textContent ?? '').includes(words))).toBe(true)
        expect(
            [...window.document.querySelectorAll('button')].some((each) => each.textContent === 'Check again')
        ).toBe(retry)

        await press(button('Move Everything else up'))
        expect(names()).toEqual(['Patch releases', 'Everything else', 'Careful at night'])
    })

    it('does not queue another request from Check again while one is in flight', async () => {
        server.ruleTest = () => answer(500, { code: 'internal', detail: 'It broke.' })
        await open()
        await checked()
        const held: Array<(value: Response | PromiseLike<Response>) => void> = []
        server.ruleTest = () => new Promise((resolve) => held.push(resolve))
        const again = () =>
            [...window.document.querySelectorAll('button')].find(
                (each) => each.textContent === 'Check again'
            ) as HTMLButtonElement
        await press(again())
        await press(again())
        expect(held).toHaveLength(1)
        held[0]?.(answer(200, { rules: [], releases: [], warnings: [] }))
        await settle()
        expect(held).toHaveLength(1)
    })

    it('quotes what cannot be read of the list in Thai', async () => {
        const first = {
            code: 'CFG-102',
            message: 'Missing required field',
            words: { id: 'CFG-102.required' }
        }
        server.ruleTest = () => answer(422, { code: 'config.invalid', detail: 'No.', errors: [first] })
        await chooseLocale('th')
        await open()
        await checked()

        expect(page()).toContain('อ่านการตั้งค่าไม่ได้ ยังไม่ได้ใส่ค่าที่ต้องมี แก้ข้อผิดพลาด')
    })

    it('says the configuration cannot be read when the whole list is refused, and asks again', async () => {
        server.ruleTest = () =>
            answer(422, {
                code: 'config.invalid',
                detail: 'Cannot be read.',
                errors: [{ code: 'CFG-101', message: 'A release type has no pattern.' }]
            })
        await open()
        await checked()

        expect(page()).toContain('The configuration cannot be read.')
        expect(page()).toContain('A release type has no pattern.')
        expect(page()).toContain('Correct the errors under Configuration, then press Check again.')
        const again = [...window.document.querySelectorAll('button')].find(
            (each) => each.textContent === 'Check again'
        )
        expect(again).not.toBeUndefined()
        server.ruleTest = () => tested([release('v1', ['matched', 'not_matched', 'not_matched'])])
        await press(again)
        await settle()

        expect(tests()).toHaveLength(2)
        expect(row('Patch releases')).toContain('Recommends on 0 of the last 1 release; matches 1')
    })

    it.each([
        ['the union of the kinds two rules name', ['app', 'release'], ['release', 'app']],
        ['only the kind a rule names', ['app'], ['app']],
        ['all kinds when one rule names none', ['app', null], ['release', 'app']]
    ])('asks for %s', async (_, named, want) => {
        const first = document_.releaseTypes[0]
        const types = [first, { ...first, id: 'app', name: 'App' }]
        server.ruleTest = () => answer(200, { rules: [], releases: [], warnings: [] })
        await open({
            ...document_,
            releaseTypes: types,
            rules: named.map((id, at) => ({
                ...patch,
                id: `r${at}`,
                name: `Rule ${at}`,
                appliesTo: id === null ? {} : { releaseTypes: [id], environments: [] }
            }))
        })
        await checked()

        expect(tests()[0]?.releaseTypes).toEqual(want)
    })

    it.each([
        ['there is no rule', starter],
        ['the rules cannot be read', { ...starter, rules: { patch } }]
    ])('asks nothing for the list where %s', async (_, doc) => {
        server.ruleTest = () => tested([release('v1', ['matched', 'not_matched', 'not_matched'])])
        await open(doc)
        await checked()

        expect(tests()).toEqual([])
    })

    it('asks nothing and shows no counts to someone who may only look', async () => {
        server.permissions = []
        server.ruleTest = () => answer(403, { code: 'auth.forbidden', detail: 'No.' })
        published(document_)
        await render('/projects/web/configure/rules')
        await checked()

        expect(names()).toHaveLength(3)
        expect(sent('POST', '/rules/test')).toEqual([])
        expect(window.document.querySelectorAll('.rulerow__hits')).toHaveLength(0)
        expect(page()).not.toContain('Recommends on')
        expect(page()).not.toContain('could not be tried')
    })
})
