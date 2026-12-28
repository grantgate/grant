// SPDX-License-Identifier: Apache-2.0
// What the rule check shows, derived from one record of its last request, its last answer and its pause.
import { describe, expect, it } from 'vitest'
import type { RuleProblem } from '../api.ts'
import {
    type Answered,
    type Asked,
    type CheckState,
    type CheckView,
    type RequestRecord,
    shownOf,
    type TriedAnswer,
    type Unsaid
} from './rule-check.ts'

const asked = (over: Partial<Asked> = {}): Asked => ({
    document: 'D1',
    rest: 'D1',
    sample: null,
    when: 'true',
    reason: '',
    typing: false,
    ...over
})
const problem: RuleProblem = {
    code: 'CEL-101',
    severity: 'error',
    message: 'There is no pach on a version.',
    path: 'rules[0].when',
    pointer: ['rules', 0, 'when']
}
const answered = (over: Partial<Asked> = {}): Answered => ({
    asked: asked(over),
    answer: { when: over.when ?? 'true', reason: over.reason ?? '', problems: [problem] }
})
const tried = (over: Partial<Asked> = {}): TriedAnswer => ({
    asked: asked(over),
    tried: {
        releases: [],
        warnings: [],
        document: {},
        sample: undefined,
        refusedCode: undefined,
        refusedMessage: undefined
    }
})
const request = (outcome: RequestRecord['outcome'], over: Partial<Asked> = {}): RequestRecord => ({
    asked: asked(over),
    outcome
})
const broke: Unsaid = { kind: 'checkFailed', detail: 'It broke.' }
const paused: Unsaid = { kind: 'paused' }
const failure = (unsaid: Unsaid = broke, over: Partial<Asked> = {}): RequestRecord =>
    request({ kind: 'failure', refused: false, unsaid }, over)
const done = (over: Partial<Asked> = {}): RequestRecord => request({ kind: 'answer' }, over)
const now = (over: Partial<Asked> = {}): Asked => asked(over)
const options = { canEdit: true, typing: false, at: 10 }

type Case = {
    name: string
    state: CheckState
    asks?: Asked
    options?: typeof options
    expect: Partial<CheckView> & Record<string, unknown>
}

const cases: Case[] = [
    {
        name: 'shows the problems of the answer for the text they were found in',
        state: { answer: answered(), request: done(), tried: tried() },
        expect: {
            answer: answered().answer,
            unsaid: undefined,
            behind: false,
            waiting: false,
            tagCurrent: true
        }
    },
    {
        name: 'hides the problems of an earlier text',
        state: { answer: answered({ when: 'old' }), request: done({ when: 'old' }), tried: tried() },
        expect: { answer: undefined, unsaid: undefined }
    },
    {
        name: 'says a failure across an edit until another request replaces it',
        state: {
            request: failure(),
            answer: answered({ when: 'old' }),
            tried: tried({ when: 'old' })
        },
        asks: now({ document: 'D2', when: 'new' }),
        expect: { answer: undefined, unsaid: broke, behind: true, waiting: true }
    },
    {
        name: 'says a failure while paused, whatever is edited',
        state: {
            request: failure(paused, { document: 'D1' }),
            pausedUntil: 100
        },
        asks: now({ document: 'D2' }),
        options: { ...options, at: 99 },
        expect: { unsaid: paused, paused: true, waiting: false }
    },
    {
        name: 'lets the pause end and asks again',
        state: { request: failure(paused), pausedUntil: 100 },
        options: { ...options, at: 100 },
        expect: { unsaid: paused, paused: false, waiting: true }
    },
    {
        name: 'keeps saying a failure until an answer replaces it, while another request asks',
        state: { request: failure(), asking: asked() },
        expect: { unsaid: broke, waiting: true }
    },
    {
        name: 'hides the failure of another text once what was tried is written again',
        state: {
            request: failure(broke, { document: 'D2' }),
            tried: tried({ document: 'D1' }),
            answer: answered({ document: 'D1' })
        },
        expect: { unsaid: undefined, behind: false, waiting: false }
    },
    {
        name: 'is behind only while the document or tag differs from the last answer',
        state: { request: done(), tried: tried(), answer: answered() },
        asks: now({ document: 'D2' }),
        expect: { behind: true }
    },
    {
        name: 'is not behind once what was tried is written again',
        state: { request: done(), tried: tried(), answer: answered() },
        expect: { behind: false, waiting: false }
    },
    {
        name: 'calls a tag current only for the document it answered',
        state: { request: done({ sample: '"v1"' }), tried: tried({ sample: '"v1"' }) },
        asks: now({ sample: '"v1"' }),
        expect: { tagCurrent: true }
    },
    {
        name: 'calls a tag not current after a failed check of that tag',
        state: {
            request: failure(broke, { sample: '"v1"' }),
            tried: tried({ sample: '"v1"' })
        },
        asks: now({ sample: '"v1"' }),
        expect: { tagCurrent: false, unsaid: broke }
    },
    {
        name: 'keeps a tag current through a failure that carried no tag',
        state: {
            request: failure(broke, { sample: null, typing: true }),
            tried: tried({ sample: '"v1"' })
        },
        asks: now({ sample: '"v1"' }),
        expect: { tagCurrent: true, unsaid: broke }
    },
    {
        name: 'calls a tag not current while its check is on its way',
        state: { asking: asked({ sample: '"v1"' }), tried: tried({ sample: '"v1"' }) },
        asks: now({ sample: '"v1"' }),
        expect: { tagCurrent: false, waiting: true }
    },
    {
        name: 'is not waiting for someone who may only look',
        state: { request: done(), tried: tried() },
        options: { ...options, canEdit: false },
        expect: { waiting: false }
    },
    {
        name: 'keeps a field’s problems while the rest changed and the new check is pending',
        state: {
            answer: answered({ rest: 'R1', when: 'true' }),
            request: done({ rest: 'R1' }),
            tried: tried({ rest: 'R1' })
        },
        asks: now({ rest: 'R2' }),
        expect: { answer: answered().answer, unsaid: undefined, waiting: true }
    },
    {
        name: 'takes away the old problems when the new check fails',
        state: {
            answer: answered({ rest: 'R1' }),
            request: failure(broke, { rest: 'R2' }),
            tried: tried({ rest: 'R1' })
        },
        asks: now({ rest: 'R2' }),
        expect: { answer: undefined, unsaid: broke, waiting: false }
    },
    {
        name: 'does not say a typing failure over the answer of the text written now',
        state: {
            request: failure(broke, { when: 'changed', typing: true }),
            answer: answered({ when: 'true', typing: true }),
            tried: tried()
        },
        expect: { answer: answered().answer, unsaid: undefined }
    },
    {
        name: 'is not waiting while a text is being typed',
        state: { request: done(), tried: tried() },
        asks: now({ document: 'D2' }),
        options: { ...options, typing: true },
        expect: { waiting: false, behind: true }
    }
]

describe('what the rule check shows', () => {
    it.each(cases)('$name', ({ state, asks = now(), options: opts = options, expect: want }) => {
        const view = shownOf(state, asks, opts)

        for (const [key, value] of Object.entries(want)) {
            expect((view as unknown as Record<string, unknown>)[key]).toEqual(value)
        }
    })
})
