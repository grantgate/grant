// SPDX-License-Identifier: Apache-2.0
// What a form of rows writes, and what it will not show, against the reader of conditions itself.
import { readRows } from '@grantgate/expression/rows'
import { describe, expect, it } from 'vitest'
import { compared, type Form, isBare, shownAsRows, textOfForm } from './rows-form.ts'

const formOf = (text: string): Form => {
    const shown = shownAsRows(text)
    if (!('form' in shown)) throw new Error(shown.refused)
    return shown.form
}
/** The rows of one condition and then of the others, as a form where they were added one by one. */
const rowsOf = (...texts: string[]): Form => ({
    ...formOf(texts[0] as string),
    rows: texts.flatMap((each) => formOf(each).rows)
})

describe('the rows of a form', () => {
    it('keeps the first line where several values become one', () => {
        const [several] = formOf('release.commit.branch in ["main", "next"]').rows
        const one = compared(several as Form['rows'][number], 'is')

        expect(one.typed).toBe('main')
        expect(textOfForm({ text: '', join: 'all', rows: [one] })).toMatchObject({
            text: 'release.commit.branch == "main"'
        })
    })

    it.each(['all', 'any'] as const)('writes what reads as rows again, where %s must hold', (join) => {
        const form: Form = { ...rowsOf('release.version.major > 2', 'release.version.patch == 0'), join }
        const said = textOfForm(form)

        expect('text' in said && readRows(said.text)).toHaveProperty('rows')
    })

    it('gives a row its test where it would not read as rows without', () => {
        const said = textOfForm(rowsOf('release.version.major > 2', 'release.version.patch == 0'))

        expect(said).toMatchObject({
            text: 'release.version.major != null && release.version.major > 2 && release.version.patch == 0'
        })
        expect('rows' in said && said.rows.some((row) => row.unguarded)).toBe(false)
    })

    it.each([
        'release.commit.branch == ""',
        'release.commit.branch in ["", "main"]',
        'release.commit.branch in [" main"]',
        'release.commit.branch == "a\\nb"'
    ])('does not show %s, which its boxes cannot hold', (text) => {
        expect(shownAsRows(text)).toEqual({ refused: expect.stringContaining('a box here cannot hold') })
    })

    it('has no condition for no row, and keeps the one for every release', () => {
        expect(textOfForm({ text: 'release.version.patch == 0', join: 'all', rows: [] })).toMatchObject({
            text: ''
        })
        expect(textOfForm(formOf('true'))).toMatchObject({ text: 'true' })
        expect(textOfForm(formOf(''))).toMatchObject({ text: '' })
    })

    it('calls a row bare only where nothing tests for it', () => {
        const form = formOf('release.version.major > 2')
        const [row] = form.rows as [Form['rows'][number]]
        const after = rowsOf('release.version.major != null && release.version.major > 1')

        expect(isBare(form, 0)).toBe(true)
        expect(isBare({ ...form, rows: [compared(row, 'is')] }, 0)).toBe(false)
        expect(isBare({ ...form, rows: [...after.rows, row] }, 1)).toBe(false)
        expect(isBare({ ...form, join: 'any', rows: [...after.rows, row] }, 1)).toBe(true)
    })
})
