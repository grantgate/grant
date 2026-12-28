// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Ages, dates and lengths of time in Thai: Gregorian dates, 24-hour times and Thai words.

import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import { ageText, clockText, dayText, durationText, momentText, timeText } from './shown.ts'

const NOW = Date.parse('2026-12-10T10:00:00Z')
const DAY_NOW = Date.parse('2026-12-10T12:00:00Z')

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('times in Thai', () => {
    it('writes Thai ages and dates, with the Gregorian year and a 24-hour clock', async () => {
        await chooseLocale('th')

        expect(ageText('2026-12-10T09:59:58Z', NOW)).toBe('เมื่อสักครู่')
        expect(ageText('2026-12-10T09:55:00Z', NOW)).toBe('5 นาทีที่ผ่านมา')
        expect(ageText('2026-12-09T10:00:00Z', NOW)).toBe('เมื่อวาน')
        expect(ageText('2026-10-01T10:00:00Z', NOW, 'UTC')).toBe('1 ต.ค. 2026')

        expect(timeText('2026-12-10T09:00:00Z', 'Asia/Bangkok')).toBe('10 ธ.ค. 2026 16:00:00 GMT+7')
        expect(clockText('2026-12-10T09:00:00Z', 'Asia/Bangkok')).toBe('16:00:00')

        expect(dayText('2026-12-10T11:59:30Z', DAY_NOW, 'UTC')).toBe('เมื่อสักครู่')
        expect(dayText('2026-12-10T08:31:00Z', DAY_NOW, 'UTC')).toBe('08:31')
        expect(dayText('2026-12-09T17:02:00Z', DAY_NOW, 'UTC')).toBe('เมื่อวาน, 17:02')
        expect(dayText('2026-12-08T22:00:00Z', DAY_NOW, 'UTC')).toBe('อังคาร 8 ธ.ค., 22:00')
        expect(dayText('2025-12-08T22:00:00Z', DAY_NOW, 'UTC')).toBe('จันทร์ 8 ธ.ค. 2025, 22:00')

        expect(momentText('2026-12-10T10:00:05Z', '2026-12-10T08:00:00Z', NOW, 'UTC')).toBe('10:00:05')
        expect(momentText('2026-12-10T10:00:05Z', '2026-12-09T23:00:00Z', NOW, 'UTC')).toBe('วันนี้, 10:00:05')
        expect(durationText(168_000)).toBe('2 นาที 48 วินาที')
        expect(durationText(168_000, true)).toBe('2 นาที 48 วิ')
        expect(durationText(4_400)).toBe('4 วินาที')
        expect(durationText(7_200_000)).toBe('2 ชั่วโมง 00 นาที')
        expect(durationText(7_200_000, true)).toBe('2 ชม. 00 นาที')
    })
})
