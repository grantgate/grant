// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import { ExpressionField } from './expression-field.tsx'
import { type Found, Problems } from './problems.tsx'
import { TemplateField } from './template-field.tsx'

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

const render = (node: ReactNode) => act(() => root.render(node))
const box = () => page.querySelector('textarea') as HTMLTextAreaElement
const described = () =>
    (box().getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent)
        .join(' | ')
const buttons = () => [...page.querySelectorAll('button')]

const text = 'release.version.pach == 0'
const problem: Found = {
    code: 'EXP-110',
    severity: 'error',
    message: 'There is no `pach` on a version. Did you mean `patch`?',
    range: { start: 16, end: 20 }
}
const nothing = () => {}
const when = { label: 'When', onChange: nothing, context: 'rule.when' as const }
const reason = { label: 'Reason', onChange: nothing, context: 'rule.reason' as const }

describe('a box of checked text', () => {
    it('ties its label and its help, and says nothing is wrong where nothing is', () => {
        render(<ExpressionField {...when} value="true" help="An expression." />)

        expect(page.querySelector('label')?.htmlFor).toBe(box().id)
        expect(box().getAttribute('aria-invalid')).toBeNull()
        expect(described()).toBe('An expression.')
        expect(box().getAttribute('spellcheck')).toBe('false')
    })

    it('marks an error, reads it with the box and shows where it is', () => {
        render(<ExpressionField {...when} value={text} problems={[problem]} />)

        expect(box().getAttribute('aria-invalid')).toBe('true')
        expect(described()).toContain('Error: There is no pach on a version. Did you mean patch?')
        expect([...page.querySelectorAll('code')].map((each) => each.textContent)).toEqual(['pach', 'patch'])

        act(() => buttons()[0]?.click())

        expect(document.activeElement).toBe(box())
        expect(text.slice(box().selectionStart, box().selectionEnd)).toBe('pach')
    })

    it('describes the box by each message, and each button by its own, without saying anything by itself', () => {
        const other: Found = { ...problem, message: 'Another.', range: { start: 0, end: 7 } }

        render(<ExpressionField {...when} value={text} help="An expression." problems={[problem, other]} />)

        expect(described()).toBe(
            'An expression. | Error: There is no pach on a version. Did you mean patch? | Error: Another.'
        )
        expect(
            buttons().map(
                (each) => document.getElementById(each.getAttribute('aria-describedby') ?? '')?.textContent
            )
        ).toEqual(['Error: There is no pach on a version. Did you mean patch?', 'Error: Another.'])
        expect(page.querySelector('[aria-live]')).toBeNull()
    })

    it.each([
        ['Unexpected character: `', 'Unexpected character: `', []],
        ['``(` is not a valid RE2 regex', '`( is not a valid RE2 regex', ['(']],
        ['`pathsChanged()` takes one glob', 'pathsChanged() takes one glob', ['pathsChanged()']]
    ])('prints a backtick that pairs with nothing: %s', (message, printed, code) => {
        render(<Problems found={[{ code: 'EXP-100', severity: 'error', message }]} />)

        expect(page.querySelector('.fault')?.textContent).toBe(`Error: ${printed}`)
        expect([...page.querySelectorAll('code')].map((each) => each.textContent)).toEqual(code)
    })

    it('says its error, warning and show button in Thai', async () => {
        await chooseLocale('th')
        render(<ExpressionField {...when} value={text} problems={[problem]} />)

        expect(described()).toContain('ข้อผิดพลาด: There is no pach on a version.')
        expect(buttons()[0]?.textContent).toBe('แสดงในข้อความ')

        const warning: Found = { code: 'TPL-120', severity: 'warning', message: 'This may be empty.' }
        render(<TemplateField {...reason} value="x" problems={[warning]} />)

        expect(page.textContent).toContain('คำเตือน: This may be empty.')
    })

    it('counts a line break of two characters as the box does, as one', () => {
        const value = 'a\r\n{{ foo.x }}'
        const range = { start: value.indexOf('foo'), end: value.indexOf('foo') + 5 }

        render(<TemplateField {...reason} value={value} problems={[{ ...problem, range }]} />)
        act(() => buttons()[0]?.click())

        expect([box().selectionStart, box().selectionEnd]).toEqual([range.start - 1, range.end - 1])
        expect(page.querySelectorAll('textarea')).toHaveLength(1)
    })

    it('tells a warning from an error', () => {
        const warning: Found = { code: 'TPL-120', severity: 'warning', message: 'This may be empty.' }

        render(<TemplateField {...reason} value="x" problems={[warning]} />)

        expect(box().getAttribute('aria-invalid')).toBeNull()
        expect(page.textContent).toContain('Warning: This may be empty.')
        expect(buttons()).toEqual([])
    })

    it.each([
        ['past the end of the text', { value: 'x' }],
        [
            'of a place that holds nothing',
            { value: text, problems: [{ ...problem, range: { start: 4, end: 4 } }] }
        ],
        ['in a box that is disabled', { value: text, disabled: true }]
    ])('offers to show nothing %s', (_, props) => {
        render(<ExpressionField {...when} problems={[problem]} {...props} />)

        expect(page.textContent).toContain('Did you mean')
        expect(buttons()).toEqual([])
    })

    it('hands on what is typed', () => {
        const typed = vi.fn()

        render(<TemplateField {...reason} value="" onChange={typed} />)
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box(), 'why')
            box().dispatchEvent(new Event('input', { bubbles: true }))
        })

        expect(typed.mock.calls).toEqual([['why']])
    })

    it('lists problems under any control, with nothing to press where nothing takes a mark', () => {
        render(<Problems id="at" found={[problem, problem]} />)

        expect(document.getElementById('at')?.querySelectorAll('.fault')).toHaveLength(2)
        expect(buttons()).toEqual([])
    })
})
