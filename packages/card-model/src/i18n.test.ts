// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { defaultRunTitle } from './index.ts'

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
