// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The key of a row's whole sentence, by the shape of what the row says.
import { afterEach, describe, expect, it } from 'vitest'
import { alsoText, askText, joinAnd, rowKeyOf } from './builder-words.ts'
import { chooseLocale, i18n } from './i18n.ts'

const shape = (over: Partial<Parameters<typeof rowKeyOf>[0]> = {}) =>
    rowKeyOf({ places: true, unknown: false, asks: true, others: false, ...over })

describe('rowKeyOf', () => {
    it('says a place, what comes first and what may ask for more', () => {
        expect(shape()).toBe('rowOnAfter')
        expect(shape({ others: true })).toBe('rowOnAfterMore')
    })

    it('says a place and that nobody has to confirm or approve', () => {
        expect(shape({ asks: false })).toBe('rowOnNobody')
        expect(shape({ asks: false, others: true })).toBe('rowOnNobodyThough')
    })

    it('says a place chosen and not there, whatever else it has to say', () => {
        expect(shape({ places: false, unknown: true })).toBe('rowOnUnknown')
        expect(shape({ places: false, unknown: true, asks: false, others: true })).toBe('rowOnUnknown')
    })

    it('says a run without an environment', () => {
        expect(shape({ places: false })).toBe('rowNoPlaceAfter')
        expect(shape({ places: false, others: true })).toBe('rowNoPlaceAfterMore')
        expect(shape({ places: false, asks: false })).toBe('rowNoPlaceNobody')
        expect(shape({ places: false, asks: false, others: true })).toBe('rowNoPlaceNobodyThough')
    })
})

describe('what a run asks for first', () => {
    const nothing = { confirm: null, passkey: false, approvals: 0 }
    const words = () => i18n.getFixedT(null, 'build')
    const asks = [
        { ...nothing, approvals: 1, on: ['A', 'B'] },
        { ...nothing, confirm: 'typed' as const, on: ['C'] },
        { ...nothing, confirm: 'dialog' as const, passkey: true, approvals: 2, on: ['D'] }
    ]

    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('names no place where all ask the same, and nothing where nothing is asked', () => {
        expect(askText([{ ...nothing, confirm: 'dialog', passkey: true, on: null }], words())).toBe(
            'a confirm and a passkey'
        )
        expect(askText([], words())).toBe('')
        expect(askText([nothing], words())).toBe('')
    })

    it('leads into every later group the same way', () => {
        expect(askText(asks, words())).toBe(
            '1 approval on A and B, and after a typed confirm on C, and after a confirm, a passkey and 2 approvals on D'
        )
    })

    it('says it in Thai', async () => {
        await chooseLocale('th', false)

        expect(askText(asks, words())).toBe(
            'ได้รับอนุมัติ 1 ครั้ง บน A และ B และหลังจากพิมพ์ยืนยัน บน C และหลังจากยืนยัน ใช้ Passkey และได้รับอนุมัติ 2 ครั้ง บน D'
        )
        expect(alsoText(['rule', 'hours'], words())).toBe('Rule หรือ เวลาทำการ')
    })

    it('leaves a space on both sides of "and" before the last name of a Thai list', async () => {
        await chooseLocale('th', false)

        expect(joinAnd(['On call', 'Releases'], words())).toBe('On call และ Releases')
        expect(joinAnd(['Development', 'Staging', 'Production'], words())).toBe(
            'Development Staging และ Production'
        )
    })

    it('says what else may ask', () => {
        expect(alsoText([], words())).toBe('')
        expect(alsoText(['rule'], words())).toBe('a rule')
        expect(alsoText(['rule', 'hours'], words())).toBe('a rule or business hours')
    })
})
