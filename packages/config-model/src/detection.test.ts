// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { isSentKind, narrowedFields, takesSent, unsentFields } from './detection.ts'

describe('what can come in by a detection source', () => {
    it('takes what is sent only by a source of its kind that names nothing else', () => {
        expect(takesSent({ kind: 'api' }, 'api')).toBe(true)
        expect(takesSent({ kind: 'manual' }, 'manual')).toBe(true)
        expect(takesSent({ kind: 'api' }, 'manual')).toBe(false)
        expect(takesSent({ kind: 'api', source: 'repo' }, 'api')).toBe(false)
        expect(takesSent({ kind: 'manual', workflow: 'build.yml' }, 'manual')).toBe(false)
    })

    it('names the fields that keep a source from taking it', () => {
        expect(unsentFields({ kind: 'api' })).toEqual([])
        expect(unsentFields({ kind: 'api', workflow: 'build.yml', source: 'repo' })).toEqual([
            'source',
            'workflow'
        ])
    })

    it('tells what to take off the first source of a kind that names something', () => {
        const sources = [{ kind: 'api' }, { kind: 'api', workflow: 'build.yml' }, { kind: 'manual' }]

        expect(narrowedFields(sources, 'api')).toEqual(['workflow'])
        expect(narrowedFields(sources, 'manual')).toEqual([])
    })

    it('knows which kinds are sent', () => {
        expect(['api', 'manual', 'scm_tag', 'scm_release', 'ci_run', undefined].filter(isSentKind)).toEqual([
            'api',
            'manual'
        ])
    })
})
