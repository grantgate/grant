// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Every saying of the registry has its Thai, with the same fields and parameters, and none is left over.

import { SAYINGS, type Saying } from '@grantgate/words'
import { IntlMessageFormat } from 'intl-messageformat'
import { afterEach, describe, expect, it } from 'vitest'
import words from '../locales/th/words.json' with { type: 'json' }
import { ApiError } from './api.ts'
import { errorHint, errorHintLang, errorLang, errorWord } from './error-text.ts'
import { chooseLocale } from './i18n.ts'
import { shownSentences, shownWords, titleAndDetail } from './server-words.ts'

const sayings: Record<string, Saying> = SAYINGS

/** The Thai sayings by id: a leaf holds fields, and every other node holds more ids. */
function thai(node: object, before = ''): Record<string, Record<string, string>> {
    return Object.fromEntries(
        Object.entries(node).flatMap(([key, value]: [string, object]) => {
            const id = before ? `${before}.${key}` : key
            const leaf = Object.values(value).every((each) => typeof each === 'string')

            return leaf ? [[id, value as Record<string, string>]] : Object.entries(thai(value, id))
        })
    )
}

type Node = { type: number; value?: string; options?: Record<string, { value: Node[] }> }

/** The arguments a message takes, and the arms of those that choose between words. */
function uses(nodes: Node[], found = new Map<string, string[]>()) {
    for (const node of nodes) {
        if (node.type === 0 || node.type === 7) continue
        const arms = Object.keys(node.options ?? {})
        found.set(String(node.value), [...(found.get(String(node.value)) ?? []), ...arms])
        for (const option of Object.values(node.options ?? {})) uses(option.value, found)
    }

    return found
}

afterEach(() => chooseLocale('en'))

describe('the Thai of what the server says', () => {
    const said = thai(words)

    it('has every id of the registry, and no other', () => {
        expect(Object.keys(said).sort()).toEqual(Object.keys(sayings).sort())
    })

    it.each(Object.keys(sayings))('%s has its fields and names exactly its parameters', (id) => {
        const { fields, params } = sayings[id] as Saying
        const messages = said[id] ?? {}

        expect(Object.keys(messages).sort()).toEqual([...fields].sort())

        const named = new Map<string, string[]>()
        for (const message of Object.values(messages)) {
            const format = new IntlMessageFormat(message, 'th', undefined, { ignoreTag: true })
            uses(format.getAst() as unknown as Node[], named)
        }

        expect([...named.keys()].sort()).toEqual(Object.keys(params).sort())
        for (const [name, kind] of Object.entries(params)) {
            // One of a closed set chooses between words, each arm one of the set or the rest.
            if (typeof kind === 'string') continue
            expect(named.get(name)).toContain('other')
            expect(named.get(name)?.filter((arm) => arm !== 'other' && !kind.includes(arm))).toEqual([])
        }
    })
})

describe('what the server says, as a page shows it', () => {
    const lock = { id: 'run.lock_conflict.wait', params: { number: 12 } }

    it('is the server’s own English in an English page', () => {
        expect(shownWords(lock, 'title', 'Another run holds the lock')).toEqual({
            text: 'Another run holds the lock',
            lang: undefined,
            stop: '.'
        })
    })

    it('is the sentence its id names in a Thai page, with its parameters', async () => {
        await chooseLocale('th')

        const shown = shownWords(lock, 'detail', 'Wait for run #12 to end.')

        expect(shown).toMatchObject({ lang: undefined, stop: '' })
        expect(shown.text).toContain('Run #12')
        expect(shown.text).not.toContain('Wait')
    })

    it('writes a list as the language does', async () => {
        await chooseLocale('th')
        const items = {
            id: 'run.policy_unavailable.draft_items',
            params: { name: 'QA', ids: ['a', 'b'], hours: 'yes' }
        }

        expect(shownWords(items, 'detail', '').text).toBe(
            'อ่าน Freeze a และ b และเวลาทำการ ของ Environment QA ไม่ได้ แก้ในฉบับร่าง'
        )
    })

    it.each([
        ['no id', undefined],
        ['an id this page does not know', { id: 'run.something_new' }],
        ['an id that is only a part of one', { id: 'run.lock_conflict' }],
        ['an id that names no words', { id: 'constructor.prototype' }],
        ['less than its sentence names', { id: 'run.lock_conflict.wait' }]
    ])('is the server’s English, marked as English, for %s', async (_, given) => {
        await chooseLocale('th')

        expect(shownWords(given, 'detail', 'Wait for the run.')).toEqual({
            text: 'Wait for the run.',
            lang: 'en',
            stop: '.'
        })
    })

    it('is the English for a choice the registry does not list, never the words for "other"', async () => {
        await chooseLocale('th')
        const words = {
            id: 'run.policy_unavailable.draft_items',
            params: { name: 'QA', ids: ['a'], hours: 'maybe' }
        }

        expect(shownWords(words, 'detail', 'Correct it.')).toMatchObject({ text: 'Correct it.', lang: 'en' })
    })

    it('gives a refusal’s hint its own words, and its own language where it has none', async () => {
        await chooseLocale('th')
        const refusal = (id: string) =>
            new ApiError(503, 'x', 'Try again.', 'If this persists, sign in again.', { words: { id } })
        const worded = refusal('run.replay_unavailable.existing')
        const unhinted = refusal('run.snapshot_unavailable.release')

        expect(errorHint(worded)).toContain('ถ้ายังเป็นอยู่')
        expect([errorLang(worded), errorHintLang(worded)]).toEqual([undefined, undefined])
        expect(errorWord(unhinted)).not.toBe('Try again.')
        expect(errorHint(unhinted)).toBe('If this persists, sign in again.')
        expect([errorLang(unhinted), errorHintLang(unhinted)]).toEqual([undefined, 'en'])
    })

    it('puts no full stop after a Thai title', async () => {
        const blocked = { title: 'Held', detail: 'Wait.', words: lock }
        expect(titleAndDetail(blocked).text).toBe('Held. Wait.')

        await chooseLocale('th')

        expect(titleAndDetail(blocked).text).toMatch(/^Run อื่นถือ Lock อยู่ Run #12 ถือ Lock อยู่/)
    })

    it('says joined sentences in Thai only where each has its Thai', async () => {
        await chooseLocale('th')
        const known = { id: 'incomplete.unevaluated' }

        expect(shownSentences([known, known], 'One. Two.').lang).toBeUndefined()
        expect(shownSentences([known, { id: 'incomplete.new' }], 'One. Two.')).toEqual({
            text: 'One. Two.',
            lang: 'en'
        })
        expect(shownSentences(undefined, 'One.')).toEqual({ text: 'One.', lang: 'en' })
    })
})
