// SPDX-License-Identifier: Apache-2.0
import { COLOR_TOKENS, RELEASE_STATUSES, RUN_STATUSES } from '@grantgate/config-model'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Button, Field, GateIcon, Note, PlaceFlag, StatusStamp, type StatusStampProps } from './index.ts'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let container: HTMLElement
let root: Root

beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
})

const render = (element: ReactNode) => act(async () => root.render(element))
const one = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector) as T
/** What a screen reader says of an element: its text, without what is hidden from it. */
const spoken = (element: Element) => {
    const copy = element.cloneNode(true) as Element

    for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove()

    return copy.textContent
}

describe('Button', () => {
    it('is a plain button named by its words, and presses', async () => {
        const press = vi.fn()

        await render(<Button onClick={press}>Publish</Button>)
        const button = one<HTMLButtonElement>('button')
        await act(async () => button.click())

        expect(button.type).toBe('button')
        expect(button.className).toBe('btn')
        expect(spoken(button)).toBe('Publish')
        expect(press).toHaveBeenCalledOnce()

        await render(<Button variant="danger-main" size="l" wide type="submit" />)

        expect(one('button').className).toBe('btn btn--danger-main btn--l btn--wide')
        expect(one<HTMLButtonElement>('button').type).toBe('submit')
    })

    it('cannot be pressed when disabled', async () => {
        const press = vi.fn()

        await render(<Button disabled onClick={press} />)
        await act(async () => one<HTMLButtonElement>('button').click())

        expect(one<HTMLButtonElement>('button').disabled).toBe(true)
        expect(press).not.toHaveBeenCalled()
    })

    it('keeps the focus while busy, and neither presses nor submits its form', async () => {
        const press = vi.fn()
        const submit = vi.fn((event) => event.preventDefault())
        const form = (busy: boolean) => (
            <form onSubmit={submit}>
                <Button type="submit" busy={busy} onClick={press} />
            </form>
        )

        await render(form(false))
        const button = one<HTMLButtonElement>('button')
        button.focus()
        await act(async () => button.click())
        await render(form(true))
        await act(async () => button.click())

        // Once each, from before it was busy.
        expect(submit).toHaveBeenCalledOnce()
        expect(press).toHaveBeenCalledOnce()
        expect(document.activeElement).toBe(button)
        expect(button.disabled).toBe(false)
        expect(button.getAttribute('aria-disabled')).toBe('true')
        expect(button.getAttribute('aria-busy')).toBe('true')
    })
})

describe('a Button that turns off under the keyboard', () => {
    const press = vi.fn()
    const form = (disabled: boolean) => (
        <form onSubmit={(event) => event.preventDefault()}>
            <Button type="submit" disabled={disabled} onClick={press} />
        </form>
    )
    const button = () => container.querySelector('button') as HTMLButtonElement

    it('keeps the focus, says that it is off and does nothing, until the focus leaves', async () => {
        press.mockClear()
        await render(form(false))
        act(() => button().focus())
        await render(form(true))

        expect(button().disabled).toBe(false)
        expect(button().getAttribute('aria-disabled')).toBe('true')
        expect(document.activeElement).toBe(button())

        const click = new MouseEvent('click', { bubbles: true, cancelable: true })
        act(() => void button().dispatchEvent(click))

        expect(press).not.toHaveBeenCalled()
        expect(click.defaultPrevented).toBe(true)

        act(() => button().blur())

        expect(button().disabled).toBe(true)
    })

    it('keeps the focus when it is the window that loses it', async () => {
        await render(form(false))
        act(() => button().focus())
        await render(form(true))

        // As on a switch to another tab: the event, and the page's focus where it was.
        act(() => void button().dispatchEvent(new FocusEvent('focusout', { bubbles: true })))

        expect(button().disabled).toBe(false)
        expect(document.activeElement).toBe(button())
    })

    it('is turned off as any other where the keyboard is elsewhere', async () => {
        await render(form(true))

        expect(button().disabled).toBe(true)
        expect(button().hasAttribute('aria-disabled')).toBe(false)
    })
})

describe('Button', () => {
    it('keeps what it is told about being inactive or at work, when it is not busy itself', async () => {
        await render(<Button aria-disabled aria-busy />)
        const button = one<HTMLButtonElement>('button')

        expect(button.getAttribute('aria-disabled')).toBe('true')
        expect(button.getAttribute('aria-busy')).toBe('true')
    })
})

describe('StatusStamp', () => {
    const all = [...RUN_STATUSES.map((run) => ({ run })), ...RELEASE_STATUSES.map((release) => ({ release }))]

    it.each(all)('has a glyph and a word for %o', async (status) => {
        await render(<StatusStamp {...status} />)

        expect(one('svg path').getAttribute('d')).toMatch(/^M/)
        expect(one('svg').getAttribute('aria-hidden')).toBe('true')
        expect(spoken(one('.stamp'))).toMatch(/^[A-Z][a-z]+( [a-z]+)*$/)
    })

    it.each([
        ['paused', { run: 'paused' }],
        ['archived', { release: 'archived' }]
    ])('shows a state it does not know by its own word: %s', async (word, status) => {
        // A server newer than the page may have one.
        await render(<StatusStamp {...(status as unknown as StatusStampProps)} />)

        expect(spoken(one('.stamp'))).toBe(word)
        expect(one('svg path').getAttribute('d')).toMatch(/^M/)
    })

    it('keeps the word for screen readers when bare', async () => {
        await render(<StatusStamp release="failed" bare />)

        expect(one('.sr').textContent).toBe('Build failed')
    })

    it('takes the word a page translates its state into', async () => {
        await render(<StatusStamp release="failed" word="บิลด์ล้มเหลว" />)

        expect(spoken(one('.stamp'))).toBe('บิลด์ล้มเหลว')
    })
})

describe('PlaceFlag', () => {
    it.each([...COLOR_TOKENS])('takes the colour of its place: %s', async (color) => {
        await render(<PlaceFlag name="Staging" color={color} />)

        expect(one('.flag').dataset.place).toBe(color)
        expect(spoken(one('.flag'))).toBe('Staging')
        expect(container.querySelector('svg')).toBeNull()
    })

    it('says that a place is protected and frozen, not only draws it', async () => {
        await render(<PlaceFlag name="Production" color="orange" protected frozen />)

        expect(spoken(one('.flag'))).toBe('Production, protected, frozen')
        expect(one('.flag').classList.contains('flag--shut')).toBe(true)
        expect(container.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(2)
    })
})

describe('Note', () => {
    it('reads out an error: what is wrong, how to mend it, and what to press', async () => {
        await render(
            <Note tone="error" title="Nothing was run." actions={<Button>Try again</Button>}>
                <p>Check the token.</p>
            </Note>
        )

        expect(spoken(one('[role="alert"]'))).toBe('Nothing was run.Check the token.Try again')
    })

    it('keeps text and the elements in it one sentence', async () => {
        await render(
            <Note title="Not checked.">
                Run <code>pnpm check</code> again.
            </Note>
        )

        expect(one('.note__more').textContent).toBe('Run pnpm check again.')
        expect(one('.note__body').children).toHaveLength(2)
    })

    it.each(['care', 'plain'] as const)('does not break in for a %s note', async (tone) => {
        await render(<Note tone={tone} title="Sent back." />)

        expect(one('[role="note"]').textContent).toBe('Sent back.')
        expect(container.querySelector('[role="alert"]')).toBeNull()
    })
})

describe('Field', () => {
    it('ties the label, the hint and the error to its input', async () => {
        await render(<Field label="Name" hint="Shown in chat." error="Give it a name." />)
        const input = one<HTMLInputElement>('input')
        const described = (input.getAttribute('aria-describedby') ?? '').split(' ')

        expect(one<HTMLLabelElement>('label').htmlFor).toBe(input.id)
        expect(described.map((id) => spoken(document.getElementById(id) as Element))).toEqual([
            'Shown in chat.',
            'Give it a name.'
        ])
        expect(input.getAttribute('aria-invalid')).toBe('true')
        // The sign and the words, however many elements the words are made of.
        expect(one('.fault').children).toHaveLength(2)
    })

    it('claims no description and no mistake where there is none', async () => {
        await render(<Field label="Name" id="name" className="font-mono" defaultValue="web" />)

        expect(one('input').className).toBe('input font-mono')
        expect(one('input').id).toBe('name')
        expect(one('input').getAttribute('aria-describedby')).toBeNull()
        expect(one('input').getAttribute('aria-invalid')).toBeNull()
    })
})

describe('GateIcon', () => {
    it.each(['open', 'half', 'shut'] as const)('draws the %s gate as decoration', async (state) => {
        await render(<GateIcon state={state} />)

        expect(one('svg').getAttribute('aria-hidden')).toBe('true')
        expect(container.querySelectorAll('path')).toHaveLength(2)
    })
})
