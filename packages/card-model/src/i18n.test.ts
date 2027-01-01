// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { defaultRunTitle, howToApprove, isHowToApprove } from './index.ts'

describe('the title of a run’s card where none is given (03 §8.8)', () => {
    it.each([
        ['en', 'succeeded', 'Deploy succeeded'],
        ['en', 'timed_out', 'Deploy timed out'],
        ['en', 'dispatch_failed', 'Deploy failed'],
        ['th', 'succeeded', 'Deploy สำเร็จ']
    ] as const)('is the label and the status word, in %s: %s', (locale, status, title) => {
        expect(defaultRunTitle('Deploy', status, locale)).toBe(title)
    })
})

describe('the line on how to approve that a saved card may still hold', () => {
    it('is known as it was before the Thai words changed, and as it is now', () => {
        const saved = howToApprove('th').replace('เข้าสู่ระบบแล้ว', 'ลงชื่อเข้าใช้')

        expect(saved).not.toBe(howToApprove('th'))
        expect(isHowToApprove({ type: 'context', text: saved })).toBe(true)
        expect(isHowToApprove({ type: 'context', text: howToApprove('th') })).toBe(true)
    })
})
