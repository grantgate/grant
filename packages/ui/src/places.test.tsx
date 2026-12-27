// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Offer, PlaceBox, PlaceField, Places, Stations, Trail } from './index.ts'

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
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)]

describe('PlaceField', () => {
    it('is a field of its colour under a heading that says it is protected', async () => {
        await render(
            <PlaceField name="Production" color="amber" protected>
                <span>Last succeeded here</span>
            </PlaceField>
        )

        expect(one('header').dataset.place).toBe('amber')
        expect(one('h3').textContent).toBe('Production (protected)')
        expect(one('h3').title).toBe('Production')
        expect(one('.place__here').textContent).toBe('Last succeeded here')
    })

    it('has no colour for what is no environment', async () => {
        await render(<PlaceField name="No environment" color={null} />)

        expect(one('header').hasAttribute('data-place')).toBe(false)
        expect(one('h3').textContent).toBe('No environment')
        expect(container.querySelector('.place__here')).toBeNull()
    })

    it('cuts the middle of a very long name, and still says all of it', async () => {
        const name = `Customer Facing Storefront Frankfurt ${'x'.repeat(40)} Blue Canary`
        await render(<PlaceField name={name} color="teal" />)

        const shown = one('h3 [aria-hidden="true"]').textContent ?? ''
        expect(shown.length).toBeLessThan(name.length)
        expect(shown.startsWith('Customer Facing')).toBe(true)
        expect(shown.endsWith('Blue Canary')).toBe(true)
        expect(shown).toContain('…')
        expect(one('h3 .sr').textContent).toBe(name)
        expect(one('h3').title).toBe(name)
    })

    it('never cuts a Thai name inside a letter with its marks', async () => {
        const name = 'ที่'.repeat(80)
        await render(<PlaceField name={name} color="teal" />)

        const [head, tail] = (one('h3 [aria-hidden="true"]').textContent ?? '').split('…')
        expect(head).toBe('ที่'.repeat((head?.length ?? 0) / 3))
        expect(tail).toBe('ที่'.repeat((tail?.length ?? 0) / 3))
    })
})

describe('the panel of places', () => {
    it('is a section for each place, with the gate before it said in words', async () => {
        await render(
            <Places shape="row" columns={2}>
                <PlaceBox name="Staging" color="teal" gate={{ state: 'open', title: 'Open' }}>
                    buttons
                </PlaceBox>
                <PlaceBox
                    name="Production"
                    color="amber"
                    protected
                    gate={{ state: 'approval', title: 'Needs 1 approval' }}
                >
                    buttons
                </PlaceBox>
            </Places>
        )

        expect(one('.places').style.getPropertyValue('--places')).toBe('2')
        expect(all('section.place').map((place) => place.getAttribute('aria-label'))).toEqual([
            'Staging',
            'Production'
        ])
        expect(all('.place__gate').map((gate) => [gate.title, gate.textContent])).toEqual([
            ['Open', 'Open'],
            ['Needs 1 approval', 'Needs 1 approval']
        ])
    })

    it('places the places of a fork by column and row, in one list', async () => {
        await render(
            <Places shape="fork" columns={2} rows={2}>
                <PlaceBox name="Staging" color="teal" at={{ column: 1, row: 1, last: true }}>
                    buttons
                </PlaceBox>
                <PlaceBox name="Thailand" color="amber" row forked at={{ column: 2, row: 1, last: false }}>
                    buttons
                </PlaceBox>
                <PlaceBox name="Vietnam" color="red" row forked at={{ column: 2, row: 2, last: true }}>
                    buttons
                </PlaceBox>
            </Places>
        )

        expect(one('.places').classList.contains('places--fork')).toBe(true)
        // Rows are declared, or a place that runs to the last of them would cover the others.
        expect(one('.places').style.getPropertyValue('--rows')).toBe('2')
        expect(container.querySelector('.place__gate')).toBeNull()
        expect(
            all('section.place').map((place) => [
                place.style.getPropertyValue('--column'),
                place.style.getPropertyValue('--row'),
                place.classList.contains('place--forked'),
                place.classList.contains('place--right'),
                place.classList.contains('place--under')
            ])
        ).toEqual([
            ['1', '1 / -1', false, false, false],
            ['2', '1', true, true, false],
            ['2', '2 / -1', true, true, true]
        ])
    })

    it('gives the room to the column with a form open in it', async () => {
        await render(
            <Places shape="row" columns={3} open={2}>
                <span />
            </Places>
        )

        expect(one('.places').classList.contains('places--open')).toBe(true)
        expect(one('.places').style.getPropertyValue('--open-columns')).toBe(
            'minmax(9.25rem, 1fr) minmax(0, 6fr) minmax(9.25rem, 1fr)'
        )
    })

    it('keeps a place where it is when the shape changes, so that what was typed in it stays', async () => {
        const panel = (shape: 'row' | 'upright') => (
            <Places shape={shape} columns={1} stations={shape === 'upright' ? <ol /> : null}>
                <PlaceBox key="a" name="Staging" color="teal">
                    <input />
                </PlaceBox>
            </Places>
        )
        await render(panel('row'))
        const typed = one<HTMLInputElement>('input')

        await render(panel('upright'))

        expect(one('.upright')).not.toBeNull()
        expect(one('input')).toBe(typed)
    })
})

describe('Trail', () => {
    it('is a step after another, each with what there is to say of it', async () => {
        await render(
            <Trail
                label="What happens next"
                steps={[
                    { key: 'a', name: 'One approval is given', detail: 'Nothing runs until then' },
                    { key: 'b', name: 'The action runs' }
                ]}
            />
        )

        expect(all('ol > li').map((step) => step.textContent)).toEqual([
            'One approval is givenNothing runs until then',
            'The action runs'
        ])
        expect(one('ol').getAttribute('aria-label')).toBe('What happens next')
    })
})

describe('Offer', () => {
    it('has the button and, under it, a line for each thing to be known', async () => {
        await render(
            <ul>
                <Offer
                    reasons={[
                        { key: 'a', content: 'Needs 1 approval before it runs.', icon: <svg /> },
                        {
                            key: 'w',
                            id: 'why-ship',
                            tone: 'care',
                            content: 'This takes an hour.',
                            icon: <svg />
                        }
                    ]}
                >
                    <button type="button">Ship</button>
                </Offer>
            </ul>
        )

        expect(one('li.offer > button').textContent).toBe('Ship')
        expect(all('.offer__why > li').map((line) => line.textContent)).toEqual([
            'Needs 1 approval before it runs.',
            'This takes an hour.'
        ])
        expect(one('#why-ship').className).toBe('is-care')
    })

    it('has no list when there is nothing to say', async () => {
        await render(
            <ul>
                <Offer reasons={[]}>
                    <button type="button">Ship</button>
                </Offer>
            </ul>
        )

        expect(container.querySelector('.offer__why')).toBeNull()
    })
})

describe('Stations', () => {
    it('is a button for each place, with the chosen one current', async () => {
        const choose = vi.fn()
        await render(
            <Stations
                label="Places"
                stations={[
                    {
                        id: 'dev',
                        name: 'Development',
                        color: 'gray',
                        status: 'Succeeded',
                        selected: false
                    },
                    {
                        id: 'qa',
                        name: 'Quality',
                        color: 'teal',
                        status: 'Next',
                        selected: true,
                        gate: { state: 'approval', title: 'Needs 1 approval' }
                    }
                ]}
                onChoose={choose}
            />
        )

        const buttons = all('button')
        expect(buttons.map((button) => button.textContent)).toEqual(['DevelopmentSucceeded', 'QualityNext'])
        expect(buttons.map((button) => button.getAttribute('aria-current'))).toEqual([null, 'true'])
        expect(all('.station__gate').map((gate) => gate.title)).toEqual(['Needs 1 approval'])
        expect(one('ol').getAttribute('aria-label')).toBe('Places')

        await act(async () => buttons[0]?.click())
        expect(choose).toHaveBeenCalledWith('dev')
    })
})
