// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Every saying of the registry has its Thai, with the same fields and parameters, and none is left over.

import { type Joined, SAYINGS, type Saying } from '@grantgate/words'
import words from '@grantgate/words/th' with { type: 'json' }
import { IntlMessageFormat } from 'intl-messageformat'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError } from './api.ts'
import { errorHint, errorHintLang, errorLang, errorWord } from './error-text.ts'
import { chooseLocale } from './i18n.ts'
import { shownCheck, shownSentences, shownWords, titleAndDetail } from './server-words.ts'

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

    it('puts a space between Thai and Latin letters', () => {
        const touching = /[ก-๛][A-Za-z]|[A-Za-z][ก-๛]/
        const found = Object.entries(said).filter(([, fields]) =>
            Object.values(fields).some((message) => touching.test(message))
        )

        expect(found.map(([id]) => id)).toEqual([])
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

    it('says of several filters which each one is and what is wrong with it', async () => {
        await chooseLocale('th')
        const none = { project: 'none', action: 'none', to: 'none', limit: 'none', cursor: 'none' }
        const filters = { ...none, actor: 'actor', from: 'order' }
        const words = { id: 'validation.failed.audit_filters', params: filters }

        expect(shownWords(words, 'detail', '').text).toBe(
            'ตัวกรอง “ใคร” ต้องเป็นรหัสผู้ดำเนินการที่ใช้ได้ “ตั้งแต่” ต้องไม่อยู่หลัง “ถึง” แก้แล้วแสดงรายการอีกครั้ง'
        )
    })

    it('calls a repository’s list by the page’s own word', async () => {
        await chooseLocale('th')
        const params = { resource: 'tags', repo: 'acme/shop' }

        expect(shownWords({ id: 'github.list_refused', params }, 'message', '').text).toBe(
            'GitHub ไม่ยอมให้ดูรายการ Tag ของ acme/shop'
        )
        const failed = { of: 'list', name: 'branches', repo: '', status: 500 }
        expect(shownWords({ id: 'github.failed', params: failed }, 'message', '').text).toContain(
            'อ่านรายการ branch ของ Repository ไม่สำเร็จ'
        )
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

    it('says each sentence of a string that joins several', async () => {
        await chooseLocale('th')
        const joined = { message: [{ id: 'failure.status_unread_as' }, { id: 'failure.not_answered' }] }

        expect(shownWords(joined, 'message', 'English')).toEqual({
            text: 'Run นี้เลยเวลาที่กำหนดแล้ว และ Grant อ่านสถานะไม่ได้: ผู้ให้บริการไม่ตอบในเวลา',
            lang: undefined,
            stop: ''
        })
    })

    it('keeps a sentence that is quoted in English among those it says', async () => {
        await chooseLocale('th')
        const joined = { message: [{ id: 'failure.search_failed_as' }, { english: 'The provider said no.' }] }

        expect(shownWords(joined, 'message', 'English').parts).toEqual([
            { text: 'การค้นหา Run ครั้งล่าสุดล้มเหลว:', lang: undefined },
            { text: 'The provider said no.', lang: 'en' }
        ])
    })

    // A newer server may join a sentence that this page does not know yet.
    it.each([
        ['one of its sentences is unknown', { message: [{ id: 'failure.not_answered' }, { id: 'new' }] }],
        ['its field has none', { hint: [{ id: 'failure.check_run' }] }],
        ['its list is empty', { message: [] }],
        ['every one of them is quoted', { message: [{ english: 'English' }] }],
        ['one is of another shape', { message: [{ id: 'failure.not_answered' }, { english: 7 }] }],
        ['one is nothing', { message: [{ id: 'failure.not_answered' }, null] }],
        ['its list is none', { message: 'failure.not_answered' }]
    ])('is the English for a joined string where %s', async (_, joined) => {
        await chooseLocale('th')

        const shown = shownWords(joined as Joined, 'message', 'English')

        expect(shown).toEqual({ text: 'English', lang: 'en', stop: '.' })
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

describe('a connection’s check, kept as it was said', () => {
    const one = { id: 'failure.secret_not_set', params: { name: 'KEY' } }

    // A hand edit of the database, or a later server's shape after going back to this one.
    it.each<[unknown]>([
        [5],
        ['text'],
        [true],
        [null],
        [[]],
        [[null]],
        [{}],
        [{ message: 5 }],
        [{ message: 'abc' }],
        [{ message: {} }],
        [{ hint: 5 }],
        [{ message: [], hint: {} }],
        [{ id: 'failure.secret_not_set', params: null }],
        [{ id: 'validation.failed.audit_filters', params: null }],
        [{ id: 'constructor' }]
    ])('is its English where what is stored is %j', async (stored) => {
        await chooseLocale('th')
        const words = stored as Parameters<typeof shownCheck>[0]
        const english = { text: 'The key was refused.', lang: 'en' }

        expect(shownCheck(words, english.text)).toMatchObject(english)
        expect(shownWords(words, 'message', english.text)).toMatchObject(english)
    })

    // What an earlier release stored under a sentence that has changed, until the next test of the connection.
    it('says a stored finding in today’s words, and in its English where the sentence is gone', async () => {
        await chooseLocale('th')
        const changed = {
            message: [{ id: 'google_chat.check.not_a_space', params: { space: 'team-room' } }]
        }
        const gone = { message: [{ id: 'google_chat.check.address_target' }] }

        const shown = shownCheck(changed, 'team-room is not a Google Chat space name.')

        expect(shown).toMatchObject({ text: expect.stringContaining('ชื่อ space'), lang: undefined })
        expect(shown.text).not.toContain('team-room')
        expect(shownCheck(gone, 'A channel has an address as its target.')).toEqual({
            text: 'A channel has an address as its target.',
            lang: 'en'
        })
    })

    it('is its English whole where only what to do cannot be read', async () => {
        await chooseLocale('th')
        const words = { message: [one], hint: 5 } as unknown as Parameters<typeof shownCheck>[0]

        expect(shownCheck(words, 'The whole of it.')).toEqual({ text: 'The whole of it.', lang: 'en' })
    })

    it('gives its parts where somebody else’s English stands among this language’s', async () => {
        await chooseLocale('th')
        const shown = shownCheck({ message: [one, { english: '<b>raw</b>' }] }, 'English')

        expect(shown.parts?.map(({ lang }) => lang)).toEqual([undefined, 'en'])
        expect(shown.parts?.[1]?.text).toBe('<b>raw</b>')
        expect(shownCheck({ message: [one] }, 'English').parts).toBeUndefined()
    })
})
