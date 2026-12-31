// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What the engines refuse is drawn in the page's language: the words are the engine's own, as a check of the
// server carries them.

import { checkTemplate, compileCel, type Issue, parseTemplate } from '@grantgate/expression'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from './i18n.ts'
import { Issues } from './ui.tsx'

let root: Root
let page: HTMLDivElement

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    page = document.body.appendChild(document.createElement('div'))
    root = createRoot(page)
})
afterEach(async () => {
    act(() => root.unmount())
    page.remove()
    await chooseLocale('en', false)
    vi.unstubAllGlobals()
})

/** The English left in a page of another language. */
const english = () => [...page.querySelectorAll('[lang="en"]')].map((each) => each.textContent)

/** The finding as a check answers it, drawn in Thai. */
async function drawn({ code, message, words }: Issue) {
    const found = {
        code,
        message,
        words,
        severity: 'error' as const,
        path: 'rules[one].reason',
        pointer: []
    }

    await act(() => chooseLocale('th', false))
    act(() => root.render(<Issues title="To fix" issues={[found]} />))

    return page.querySelector('li')?.textContent
}

const template = (source: string) => {
    const { ast, issues } = parseTemplate(source)

    return (ast ? checkTemplate(ast, 'rule.reason', 'text') : issues)[0] as Issue
}

describe('a wrong condition', () => {
    it.each([
        ['actor.login == ""', 'ใช้ `actor` ตรงนี้ไม่ได้ (EXP-111)'],
        ['release.tag.startWith("v")', 'ไม่มี `.startWith()` หมายถึง `.startsWith()` หรือไม่ (EXP-121)'],
        ['release.tag.matches("(")', '`(` ไม่ใช่ regex ของ RE2 ที่ถูกต้อง: missing closing ) (EXP-130)'],
        ['duration("2d") > duration("1s")', 'duration() ไม่รับหน่วยวัน ให้เขียน `48h` แทน `2d` (EXP-121)'],
        [
            `release.tag.matches("${'(?:abcdefg){1000}'.repeat(15)}")`,
            /ลดจำนวนการซ้ำ หรือตรวจความยาวด้วย size\(\) \(EXP-130\)$/
        ],
        // And two of the library's own sentences.
        ['1 +', 'เงื่อนไขยังเขียนไม่จบ (EXP-101)'],
        ['release.tag == 1 && !1', 'ใช้ตัวดำเนินการกับค่าชนิดนี้ไม่ได้: !int (EXP-121)']
    ])('is said in Thai: %s', async (source, said) => {
        const found = compileCel(source, 'rule.when').issues[0] as Issue

        expect(await drawn(found)).toEqual(
            typeof said === 'string' ? `rules[one].reason ${said}` : expect.stringMatching(said)
        )
        expect(english()).toEqual([])
    })
})

describe('a wrong template', () => {
    it.each([
        [
            '{{ release.tag',
            'rules[one].reason `{{` ยังไม่ปิด ให้เติม `}}` หรือเขียน `\\{{` ถ้าต้องการปีกกาจริง (TPL-100)'
        ],
        [
            '{{ release.tag | shout }}',
            /^rules\[one\]\.reason ไม่มี filter ชื่อ `shout` ที่ใช้ได้คือ default lower .+ และ date \(TPL-103\)$/
        ],
        [
            '{{ release.tag | truncate }}',
            'rules[one].reason filter `truncate` รับค่า 1 ถึง 2 ตัว แต่ใส่มา 0 ตัว (TPL-104)'
        ],
        ['{{ nothing.here }}', 'rules[one].reason ใช้ `nothing` ตรงนี้ไม่ได้ (TPL-110)']
    ])('is said in Thai: %s', async (source, said) => {
        expect(await drawn(template(source))).toEqual(
            typeof said === 'string' ? said : expect.stringMatching(said)
        )
        expect(english()).toEqual([])
    })
})
