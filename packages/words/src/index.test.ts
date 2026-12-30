// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { joined, SAYINGS, type Saying, said } from './index.ts'
import { untold } from './testing.ts'

const sayings: Record<string, Saying> = SAYINGS
const ids = Object.keys(sayings)

describe('the registry of sayings', () => {
    it('has no id inside another, which the other language could not keep', () => {
        expect(ids.filter((id) => ids.some((other) => other.startsWith(`${id}.`)))).toEqual([])
    })

    it('gives every saying a field', () => {
        expect(ids.filter((id) => !sayings[id]?.fields.length)).toEqual([])
    })

    it('calls a time, and only a time, what ends in At', () => {
        const wrong = Object.values(sayings).flatMap(({ params }) =>
            Object.entries(params).filter(([name, kind]) => name.endsWith('At') !== (kind === 'time'))
        )

        expect(wrong).toEqual([])
    })
})

describe('said', () => {
    it('names the sentence beside its English', () => {
        const text = { title: 'Held', detail: 'Wait for run #12 to end.' }

        expect(said('run.lock_conflict.wait', { params: { number: 12 }, ...text })).toEqual({
            ...text,
            words: { id: 'run.lock_conflict.wait', params: { number: 12 } }
        })
    })

    it('leaves out parameters where there are none', () => {
        expect(said('incomplete.unevaluated', { message: 'No.' })).toEqual({
            message: 'No.',
            words: { id: 'incomplete.unevaluated' }
        })
    })

    it('takes only a known id with its own parameters and fields', () => {
        const wrong = () => {
            // @ts-expect-error no saying has this id
            said('run.nothing', { title: '', detail: '' })
            // @ts-expect-error the parameters are missing
            said('run.lock_conflict.wait', { title: '', detail: '' })
            // @ts-expect-error the number is missing
            said('run.lock_conflict.wait', { params: {}, title: '', detail: '' })
            // @ts-expect-error not a parameter of it
            said('run.lock_conflict.wait', { params: { number: 1, name: 'x' }, title: '', detail: '' })
            // @ts-expect-error a saying without parameters takes none
            said('run.not_in_run_list', { params: { name: 'x' }, title: '', detail: '' })
            // @ts-expect-error the detail is missing
            said('run.not_in_run_list', { title: '' })
            // @ts-expect-error it has no hint
            said('run.not_in_run_list', { title: '', detail: '', hint: '' })
        }
        void wrong
    })
})

describe('untold', () => {
    const of = (detail: string) =>
        said('run.lock_conflict.wait', { params: { number: 12 }, title: 'Held', detail })

    it('is empty where the English holds every parameter', () => {
        expect(untold(of('Wait for run #12 to end.'))).toEqual([])
    })

    it('names a parameter the English does not hold', () => {
        expect(untold(of('Wait for the run to end.'))).toEqual(['number'])
    })

    it('names what is wrong with an answer that has no words, or an id of its own', () => {
        expect(untold({})).toEqual(['no words'])
        expect(untold({ words: { id: 'toString' } })).toEqual(['unknown id toString'])
    })
})

describe('joined', () => {
    const lead = said('failure.search_failed_as', { message: 'The search failed:' })
    const advice = said('provider.unknown', { hint: 'Check there.' })

    it('names each sentence by its id, or as its English, and flattens what is joined already', () => {
        const theirs = { message: 'It said no.', hint: 'Sign in.' }
        const first = joined([lead, theirs], [advice, theirs])

        expect(first).toEqual({
            message: 'The search failed: It said no.',
            hint: 'Check there. Sign in.',
            words: {
                message: [lead.words, { english: 'It said no.' }],
                hint: [advice.words, { english: 'Sign in.' }]
            }
        })
        expect(joined([first], [first]).words).toEqual(first.words)
    })

    // Its English says all there is, so there is nothing to name.
    it('has no list for a string with no id at all', () => {
        expect(joined([{ message: 'No.' }], [{ hint: 'Wait.' }])).toEqual({ message: 'No.', hint: 'Wait.' })
    })

    it('takes a saying that has no such field for none', () => {
        expect(joined([{ message: 'No.', words: advice.words }, lead], []).words).toEqual({
            message: [{ english: 'No.' }, lead.words]
        })
    })
})
