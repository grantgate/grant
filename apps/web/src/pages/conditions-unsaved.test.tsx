// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What rows hold that the draft does not have: unfinished, discarded, or met by a change made elsewhere.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import { field, holding, movedClock, rows, value, written } from './conditions.fixtures.tsx'
import {
    draftAt,
    press,
    refetchDraft,
    render,
    scriptedPages,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'
import { box, document_, page, patch, published, tab } from './rule.fixtures.tsx'

scriptedPages()
movedClock()

const elsewhere = async (when: string) => {
    server.draft = draftAt(2, { ...document_, rules: [{ ...patch, when }] })
    await refetchDraft()
}

describe('rows the draft does not have', () => {
    it('says that nothing is saved while a row is unfinished, and asks before the page is left', async () => {
        const asks = vi.fn(() => false)
        vi.stubGlobal('confirm', asks)
        const router = await holding('release.version.patch == 0')
        await press('Condition')
        await type(value(1), '5')

        expect(await written()).toBeUndefined()
        expect(page()).toContain('Not saved: finish condition 2 first.')
        expect(page()).toContain('Not saved: a condition is not finished.')
        const review = [...window.document.querySelectorAll('button')].find(
            (each) => each.textContent === 'Review and publish'
        )
        expect(review?.disabled).toBe(true)
        await tab('Expression')
        expect(page()).toContain('what was changed under Conditions is not finished.')

        const list = { to: '/projects/$project/configure/rules', params: { project: 'web' } }
        await waitInAct(() => void router.navigate(list as never))
        await settle()
        expect(asks).toHaveBeenCalledOnce()
        expect(router.state.location.pathname).toBe('/projects/web/configure/rules/patch')
        expect(box('Expression').value).toBe('release.version.patch == 0')

        await tab('Conditions')
        await type(value(2), '1')
        expect(await written()).toBe('release.version.patch == 5 && release.version.patch == 1')
        expect(page()).not.toContain('Not saved')
    })

    it('keeps unfinished rows when the condition is changed elsewhere, to be kept or given up', async () => {
        await holding('release.version.patch == 0')
        await press('Condition')

        await elsewhere('release.version.minor == 4')

        expect(rows()).toHaveLength(2)
        expect(page()).toContain('This condition was changed elsewhere since')
        expect(page()).toContain('Not saved: a condition was changed elsewhere.')
        await type(value(2), '1')
        expect(await written()).toBeUndefined()
        await press('Keep these rows')
        expect(await written()).toBe('release.version.patch == 0 && release.version.patch == 1')
        expect(page()).not.toContain('changed elsewhere')
        expect(document.activeElement).toBe(field('What condition 1 looks at'))
    })

    it('shows the other condition as it is written, whatever looks like markup in it', async () => {
        await holding('release.version.patch == 0')
        await press('Condition')
        await elsewhere('release.commit.branch == "<main>"')

        expect(page()).toContain('The other is release.commit.branch == "<main>"')
    })

    it('takes the other condition over unfinished rows when that is chosen', async () => {
        await holding('release.version.patch == 0')
        await press('Condition')
        await elsewhere('release.version.minor == 4')

        await press('Take the other condition')

        expect(rows()).toHaveLength(1)
        expect(value(1).value).toBe('4')
        expect(page()).not.toContain('Not saved')
    })

    it('throws unfinished rows away with the draft, which they alone are enough to discard', async () => {
        const first = { ...document_, rules: [{ ...patch, when: 'release.version.patch == 0' }] }
        published(first)
        vi.stubGlobal('confirm', () => true)
        await render('/projects/web/configure/rules/patch')
        await press('Condition')

        await press('Discard')

        expect(rows()).toHaveLength(1)
        expect(page()).not.toContain('Not saved')
    })

    it('discards what was typed into rows that were not finished', async () => {
        published({ ...document_, rules: [{ ...patch, when: 'release.version.patch == 0' }] })
        vi.stubGlobal('confirm', () => true)
        await holding('release.version.patch == 0')
        await press('Condition')
        await type(value(1), '5')

        await press('Discard')

        expect(rows()).toHaveLength(1)
        expect(value(1).value).toBe('0')
        expect(page()).not.toContain('Not saved')
    })

    it('says in the bar that a condition is too long, not that it is unfinished', async () => {
        await holding('release.commit.branch == "main"')

        await type(value(1), 'x'.repeat(2000))

        expect(page()).toContain('Not saved: a condition is too long.')
        expect(page()).not.toContain('not finished')
    })
})

describe('rows the draft does not have, in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    const valueThai = (row: number) =>
        window.document.querySelector<HTMLInputElement>(
            `input[aria-label="ค่าของเงื่อนไขที่ ${row}"]`
        ) as HTMLInputElement

    it('says why a row is not saved in Thai', async () => {
        await chooseLocale('th')
        await holding('release.version.patch == 0')
        await press('เงื่อนไข')

        expect(page()).toContain('ยังไม่ได้บันทึก: เงื่อนไขยังเขียนไม่เสร็จ')
    })

    it('says a condition too long in Thai', async () => {
        await chooseLocale('th')
        await holding('release.commit.branch == "main"')
        await type(valueThai(1), 'x'.repeat(2000))

        expect(page()).toContain('ยังไม่ได้บันทึก: เงื่อนไขยาวเกินไป')
    })

    it('says a condition changed elsewhere in Thai', async () => {
        await chooseLocale('th')
        await holding('release.version.patch == 0')
        await press('เงื่อนไข')
        await elsewhere('release.version.minor == 4')

        expect(page()).toContain('ยังไม่ได้บันทึก: เงื่อนไขถูกเปลี่ยนที่อื่น')
    })
})
