// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { evaluateCondition } from './index.ts'

// A mobile "OTA vs native build" rule: patch 0 opens a new runtime, so OTA cannot reach it.
describe('evaluateCondition', () => {
    const release = (patch: number) => ({ release: { version: { major: 1, minor: 4, patch } } })

    it('recommends a native build when the patch is 0', () => {
        expect(evaluateCondition('release.version.patch == 0', release(0))).toBe(true)
    })

    it('does not match a patch release', () => {
        expect(evaluateCondition('release.version.patch == 0', release(2))).toBe(false)
    })

    it('rejects a condition that is not boolean', () => {
        expect(() => evaluateCondition('release.version.patch', release(2))).toThrow(TypeError)
    })
})
