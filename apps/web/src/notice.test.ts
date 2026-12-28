// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Notices carried between pages: a key with its namespace, translated at render, so a switch follows.

import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from './i18n.ts'
import { noticeText, said } from './notice.ts'

describe('notices in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says the builder notices in Thai, and in English after a switch', async () => {
        await chooseLocale('th')

        expect(noticeText(said('build:builder.checkedBeforeReview'))).toBe('เซิร์ฟเวอร์ตรวจฉบับร่างนี้แล้วก่อนเปิดรีวิว')
        expect(noticeText(said('build:builder.checkFailed', { why: 'network' }))).toBe(
            'ตอนนี้เซิร์ฟเวอร์ตรวจฉบับร่างไม่ได้: network'
        )

        await chooseLocale('en', false)
        expect(noticeText('Saved.')).toBe('Saved.')
        expect(noticeText(said('build:builder.checkedBeforeReview'))).toBe(
            'The server checked this draft before review.'
        )
        expect(noticeText(said('build:builder.checkFailed', { why: 'network' }))).toBe(
            'The server could not check the draft just now: network'
        )
    })
})
