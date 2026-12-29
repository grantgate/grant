// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Freezes of an environment (12 §15.1) as the builder says and writes them, against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { TYPING_MS } from '../draft-saver.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import {
    draftAt,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'
import { asPublished } from './published.fixtures.ts'

scriptedPages()
movedClock()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const weekend = { id: 'weekend', cron: '0 18 * * 5', duration: '62h', reason: 'Weekend freeze' }
const holidays = {
    id: 'holidays',
    start: '2026-12-24T00:00:00+07:00',
    end: '2027-01-04T08:00:00+07:00',
    reason: 'Holidays'
}
const zoned = { ...(starter.project as object), timezone: 'Asia/Bangkok' }
const staging = (policies?: unknown) => ({
    id: 'staging',
    name: 'Staging',
    ...(policies !== undefined && { policies })
})

const click = async (target: HTMLElement | null | undefined) => {
    if (!target) throw new Error(`Nothing to press in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const dialog = () => window.document.querySelector('dialog') as HTMLDialogElement
const text = () => dialog().textContent ?? ''
const open = async (policies?: unknown) => {
    server.draft = draftAt(1, { ...starter, project: zoned, environments: [staging(policies)] })
    await render('/projects/web/configure/environments')
    await click(window.document.querySelector<HTMLElement>('button[aria-label^="When and how"]'))
}
const button = (label: string) =>
    [...dialog().querySelectorAll('button')].find(
        (each) => (each.getAttribute('aria-label') ?? each.textContent) === label
    )
const labelled = <T extends HTMLElement = HTMLInputElement>(label: string) => {
    const by = [...dialog().querySelectorAll('label')].find((each) => each.textContent === label)
    const found =
        dialog().querySelector(`[aria-label="${label}"]`) ??
        (by ? window.document.getElementById(by.htmlFor) : null)
    if (!found) throw new Error(`No control "${label}" in: ${text()}`)

    return found as T
}
const choose = async (label: string, value: string) => {
    const select = labelled<HTMLSelectElement>(label)
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
const saved = async () => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(TYPING_MS + 100))
    await settle()
}
type Policies = { freeze?: Record<string, unknown>[]; freezeDates?: Record<string, unknown>[] }
const policies = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { environments: { policies?: Policies }[] } })
        ?.document.environments[0]?.policies

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('weekly freezes', () => {
    it('adds one for the weekend, said in words in the sheet and on the row', async () => {
        await open()
        await click(button('Add a weekly window'))

        expect(policies()).toEqual({
            freeze: [{ id: 'weekly', cron: '0 18 * * FRI', duration: '62h', reason: 'Weekend freeze' }]
        })
        expect(text()).toContain('Friday 18:00 to Monday 08:00, every week')
        expect(window.document.querySelector('.envbig')?.textContent).toContain(
            'Frozen Friday 18:00 to Monday 08:00, every week.'
        )
        expect(window.document.activeElement).toBe(labelled('Reason'))
    })

    it('writes the end as a duration, and the start as a cron', async () => {
        await open({ freeze: [weekend] })
        await click(button('Edit Weekend freeze'))
        await choose('Until: day', '2')

        // Only the end moved: the cron stays as it was written.
        expect(policies()?.freeze?.[0]).toMatchObject({ cron: '0 18 * * 5', duration: '86h' })

        await choose('From: day', '4')
        expect(policies()?.freeze?.[0]).toMatchObject({ cron: '0 18 * * THU', duration: '110h' })

        await type(labelled('From: time'), '17:30')
        await saved()
        expect(policies()?.freeze?.[0]).toMatchObject({ cron: '30 17 * * THU', duration: '110h30m' })
    })

    it('does not take a window that ends when it starts', async () => {
        await open({ freeze: [{ ...weekend, cron: '0 8 * * MON', duration: '1h' }] })
        await click(button('Edit Weekend freeze'))
        await type(labelled('Until: time'), '08:00')
        await saved()

        expect(text()).toContain('cannot end at the time it starts')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('counts on the row those it cannot say as more than the one it says', async () => {
        await open({ freeze: [weekend, { ...weekend, id: 'month', cron: '0 12 1 * *' }] })

        expect(window.document.querySelector('.envbig')?.textContent).toContain(
            'Frozen Friday 18:00 to Monday 08:00, every week. It has 1 more recurring freeze.'
        )
    })

    it('leaves a published environment as it was once a window is added and removed', async () => {
        const document = asPublished({ ...starter, project: zoned, environments: [staging()] })
        server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
        server.draft = draftAt(1, document)
        await render('/projects/web/configure/environments')
        await click(window.document.querySelector<HTMLElement>('button[aria-label^="When and how"]'))
        await click(button('Add a weekly window'))
        await click(button('Remove Weekend freeze'))

        expect(policies()).toEqual(document.environments[0].policies)
    })

    it('keeps the box a cron is typed in, also once days could say it', async () => {
        await open({ freeze: [{ ...weekend, cron: '0 18 * * 1-5' }] })
        await click(button('Edit Weekend freeze'))
        const box = labelled('Cron, when it starts')
        await act(async () => box.focus())
        await type(box, '0 18 * * 1')
        await saved()

        expect(labelled('Cron, when it starts')).toBe(box)
        expect(window.document.activeElement).toBe(box)

        await click(button('Set it by day and time'))
        expect(labelled<HTMLSelectElement>('From: day').value).toBe('1')
        await click(button('Write it as cron'))
        expect(labelled('Cron, when it starts').value).toBe('0 18 * * 1')
    })

    it('leaves the keyboard on the button that changes between days and cron', async () => {
        await open({ freeze: [weekend] })
        await click(button('Edit Weekend freeze'))
        for (const [press, then] of [
            ['Write it as cron', 'Set it by day and time'],
            ['Set it by day and time', 'Write it as cron']
        ] as const) {
            const toggle = button(press) as HTMLButtonElement
            toggle.focus()
            await click(toggle)
            expect(window.document.activeElement?.textContent).toBe(then)
        }
    })

    it('says no longer that a window was refused once its fields are another way', async () => {
        await open({ freeze: [{ ...weekend, cron: '0 8 * * MON', duration: '1h' }] })
        await click(button('Edit Weekend freeze'))
        await type(labelled('Until: time'), '08:00')
        expect(text()).toContain('cannot end at the time it starts')

        await click(button('Write it as cron'))
        await click(button('Set it by day and time'))
        expect(text()).not.toContain('cannot end at the time it starts')
    })

    it('keeps the cron box of a window someone else made cron, also once days could say it', async () => {
        await open({ freeze: [weekend] })
        await click(button('Edit Weekend freeze'))
        const theirs = { freeze: [{ ...weekend, cron: '0 12 1 * *' }] }
        server.draft = draftAt(2, { ...starter, project: zoned, environments: [staging(theirs)] })
        await type(labelled('Reason'), 'Month end')
        await saved()
        const box = labelled('Cron, when it starts')
        expect(box.value).toBe('0 12 1 * *')

        await type(box, '0 18 * * 1')
        await saved()
        expect(labelled('Cron, when it starts')).toBe(box)
    })

    it('names the time zone of a window where it is not the project’s', async () => {
        await open({
            freeze: [
                { ...weekend, timezone: 'America/New_York' },
                { ...weekend, id: 'ours', reason: 'Ours', timezone: 'Asia/Bangkok' }
            ]
        })

        const said = 'Friday 18:00 to Monday 08:00, every week, by the clock of America/New_York'
        expect(text()).toContain(said)
        expect(text()).not.toContain('every week, by the clock of Asia/Bangkok')
        expect(window.document.querySelector('.envbig')?.textContent).toContain(`Frozen ${said}.`)
    })

    it('opens one of two windows that share an id', async () => {
        await open({ freeze: [weekend, { ...weekend, reason: 'Another' }] })
        await click(button('Edit Another'))

        expect(dialog().querySelectorAll('.freezes__fields')).toHaveLength(1)
        expect(labelled('Reason').value).toBe('Another')
    })

    it('shows an object where a text belongs as it is written', async () => {
        const odd = { toString: 1 }
        server.draft = draftAt(1, {
            ...starter,
            project: { ...zoned, timezone: odd },
            environments: [
                staging({ freeze: [{ id: odd, cron: odd, duration: odd, reason: odd, timezone: odd }] })
            ]
        })
        await render('/projects/web/configure/environments')
        await click(window.document.querySelector<HTMLElement>('button[aria-label^="When and how"]'))

        expect(text()).toContain('Cron {"toString":1}, lasting {"toString":1}')
        await click(button('Edit {"toString":1}'))
        expect(labelled('Cron, when it starts').value).toBe('{"toString":1}')
    })

    it('leaves a cron it cannot say as it is, shown as cron', async () => {
        await open({ freeze: [{ ...weekend, cron: '0 12 1 * *', duration: '24h' }] })

        expect(text()).toContain('Cron 0 12 1 * *, lasting 24h')
        expect(window.document.querySelector('.envbig')?.textContent).toContain('It has 1 recurring freeze.')
        await click(button('Edit Weekend freeze'))
        expect(labelled<HTMLInputElement>('Cron, when it starts').value).toBe('0 12 1 * *')
        await type(labelled('Reason'), 'Month start')
        await saved()
        expect(policies()?.freeze?.[0]).toEqual({
            ...weekend,
            cron: '0 12 1 * *',
            duration: '24h',
            reason: 'Month start'
        })
    })

    it('shows what is wrong with one at its field', async () => {
        await open({ freeze: [{ ...weekend, cron: '0 0 30 2 *' }] })
        await click(button('Edit Weekend freeze'))

        expect(labelled('Cron, when it starts').getAttribute('aria-invalid')).toBe('true')
    })

    it('removes one, and the policies with the last, with the keyboard on what is left', async () => {
        await open({ freeze: [weekend, { ...weekend, id: 'night', reason: 'Night' }] })
        await click(button('Remove Weekend freeze'))

        expect(policies()?.freeze?.map(({ id }) => id)).toEqual(['night'])
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Remove Night')

        await click(button('Remove Night'))
        expect(policies()).toBeUndefined()
        expect(window.document.activeElement?.textContent).toBe('Add a weekly window')
    })

    it('says what is written of break glass, which nothing honours', async () => {
        await open({ freezeBehavior: 'break_glass' })

        expect(text()).toContain('freezeBehavior is written as "break_glass"')
        expect(text()).toContain('cannot override a freeze yet')
    })

    it('does not break on lists of the wrong shape, or items with nothing in them', async () => {
        await open({ freeze: 'weekends', freezeDates: [{}] })

        expect(text()).toContain('Written in a way this page cannot show')
        expect(button('Add a weekly window')).toBeUndefined()
        expect(text()).toContain('— to —')
    })

    it('can be read and not changed while the draft waits for approval', async () => {
        server.draft = {
            ...draftAt(1, {
                ...starter,
                environments: [staging({ freeze: [weekend] })]
            }),
            status: 'pending_approval'
        }
        await render('/projects/web/configure/environments')
        await click(window.document.querySelector<HTMLElement>('button[aria-label^="When and how"]'))

        expect(dialog().querySelector('fieldset')?.disabled).toBe(true)
        expect(text()).toContain('Friday 18:00 to Monday 08:00, every week')
    })

    it('stops at twenty windows', async () => {
        await open({ freeze: Array.from({ length: 20 }, (_, at) => ({ ...weekend, id: `w${at}` })) })

        expect(button('Add a weekly window')?.disabled).toBe(true)
    })
})

describe('freezes on dates', () => {
    it('adds dates after today by UTC where the project’s zone cannot be read', async () => {
        vi.setSystemTime(new Date('2027-06-15T12:00:00Z'))
        server.draft = draftAt(1, {
            ...starter,
            project: { ...zoned, timezone: 'Mars/Olympus' },
            environments: [staging()]
        })
        await render('/projects/web/configure/environments')
        await click(window.document.querySelector<HTMLElement>('button[aria-label^="When and how"]'))
        await click(button('Add dates'))
        await saved()

        expect((policies() as { freezeDates?: unknown[] }).freezeDates?.[0]).toMatchObject({
            start: '2027-06-16T00:00:00+00:00',
            end: '2027-06-17T00:00:00+00:00'
        })
    })

    it('shows a time without its offset as it is written, and does not rewrite it', async () => {
        const range = { id: 'd', start: '2026-12-30T00:00:00', end: { toString: 1 }, reason: 'Year end' }
        await open({ freezeDates: [range] })
        expect(text()).toContain('2026-12-30T00:00:00 to {"toString":1}')

        await click(button('Edit Year end'))
        expect(labelled('Starts').value).toBe('2026-12-30T00:00:00')
        expect(labelled('Starts').readOnly).toBe(true)
        expect(labelled('Ends').readOnly).toBe(true)
    })

    it('adds tomorrow by the project’s clock', async () => {
        vi.setSystemTime(new Date('2026-12-29T20:00:00Z'))
        await open()
        await click(button('Add dates'))

        // Bangkok is on 30 December already.
        expect(policies()?.freezeDates).toEqual([
            {
                id: 'dates',
                start: '2026-12-31T00:00:00+07:00',
                end: '2027-01-01T00:00:00+07:00',
                reason: 'Holiday freeze'
            }
        ])
    })

    it('says them by the project’s clock and writes what is chosen with its offset', async () => {
        await open({ freezeDates: [holidays] })
        expect(text()).toContain('Thu, 24 Dec 2026, 00:00 to Mon, 4 Jan 2027, 08:00')
        await click(button('Edit Holidays'))
        expect(labelled<HTMLInputElement>('Starts').value).toBe('2026-12-24T00:00')

        await type(labelled('Ends'), '2027-01-02T18:30')
        await saved()
        expect(policies()?.freezeDates?.[0]).toEqual({ ...holidays, end: '2027-01-02T18:30:00+07:00' })
    })

    it('keeps a year half typed out of the draft', async () => {
        await open({ freezeDates: [holidays] })
        await click(button('Edit Holidays'))
        await type(labelled('Ends'), '0002-01-02T18:30')
        await saved()

        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('says a range longer than 30 days at its end', async () => {
        await open({ freezeDates: [{ ...holidays, end: '2027-03-01T00:00:00+07:00' }] })
        await click(button('Edit Holidays'))

        expect(labelled('Ends').getAttribute('aria-invalid')).toBe('true')
        expect(text()).toContain('at most 30 days')
    })
})

describe('the calendar', () => {
    const cell = (date: string) => dialog().querySelector(`[data-date="${date}"]`)
    const read = () => [...dialog().querySelectorAll('.sr-only li')].map((each) => each.textContent)

    it('hatches the next four weeks and says each time in words', async () => {
        vi.setSystemTime(new Date('2026-12-29T03:00:00Z'))
        await open({ freeze: [weekend] })

        expect(dialog().querySelectorAll('.month__cell')).toHaveLength(28)
        expect(cell('2027-01-02')?.querySelector('.month__frozen')).not.toBeNull()
        expect(cell('2027-01-05')?.querySelector('.month__frozen')).toBeNull()
        expect(dialog().querySelector('.month')?.getAttribute('aria-hidden')).toBe('true')
        expect(read()[1]).toBe('Frozen Fri, 1 Jan 2027, 18:00 to Mon, 4 Jan 2027, 08:00: Weekend freeze')
    })

    it('says so where a window cannot be read', async () => {
        await open({ freeze: [{ ...weekend, cron: 'soon' }] })

        expect(text()).toContain('Not drawn, as they cannot be read: Weekend freeze.')
        expect(text()).toContain('No freeze in these four weeks.')
    })

    it('reads two windows that say the same as two, also after one is changed', async () => {
        vi.setSystemTime(new Date('2026-12-29T03:00:00Z'))
        const errors = vi.spyOn(console, 'error')
        await open({ freeze: [weekend, { ...weekend, id: 'twin' }] })
        const both = read().length
        await click(dialog().querySelectorAll<HTMLElement>('button[aria-label="Edit Weekend freeze"]')[0])
        await choose('Until: day', '2')

        expect(read()).toHaveLength(both)
        expect(errors.mock.calls.flat().join(' ')).not.toContain('same key')
        errors.mockRestore()
    })

    it('says a window that is in force the whole four weeks as that', async () => {
        await open({ freeze: [{ ...weekend, cron: '0 0 * * *', duration: '25h', reason: 'Always' }] })

        expect(read()).toEqual(['Frozen the whole four weeks: Always'])
    })

    it('gives no end of a window still in force when the four weeks end', async () => {
        vi.setSystemTime(new Date('2026-12-29T03:00:00Z'))
        await open({ freeze: [{ ...weekend, cron: '0 0 * JAN *', duration: '25h', reason: 'January' }] })

        expect(read()).toEqual(['Frozen from Fri, 1 Jan 2027, 00:00, and on past these four weeks: January'])
    })

    it('keeps the end of a window that only crosses the end of the four weeks', async () => {
        vi.setSystemTime(new Date('2026-12-29T03:00:00Z'))
        await open({ freeze: [{ ...weekend, cron: '0 18 * * FRI', duration: '63h', reason: 'Weekend' }] })

        expect(read().at(-1)).toBe('Frozen Fri, 22 Jan 2027, 18:00 to Mon, 25 Jan 2027, 09:00: Weekend')
    })

    it('says that a window it cannot read holds up publishing, not runs', async () => {
        await open({ freeze: [{ ...weekend, cron: 'soon' }] })

        expect(text()).toContain('The draft cannot be published until they are corrected.')
        expect(text()).not.toContain('refused')
    })

    it('names a list it cannot read by its heading', async () => {
        await open({ freeze: [weekend], freezeDates: 'holidays' })

        expect(text()).toContain('Not drawn, as they cannot be read: On dates.')
    })

    it('is not there where nothing freezes', async () => {
        await open()

        expect(dialog().querySelector('.month')).toBeNull()
    })
})

describe('in Thai', () => {
    it('says a window in words', async () => {
        await chooseLocale('th', false)
        server.draft = draftAt(1, { ...starter, environments: [staging({ freeze: [weekend] })] })
        await render('/projects/web/configure/environments')
        await click(window.document.querySelector<HTMLElement>('button[aria-label^="เปิดเมื่อไร"]'))

        expect(text()).toContain('ทุกสัปดาห์ วันศุกร์ 18:00 ถึง วันจันทร์ 08:00')
    })
})
