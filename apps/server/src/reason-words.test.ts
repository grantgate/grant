// SPDX-License-Identifier: Apache-2.0
import { said } from '@grantgate/words'
import { describe, expect, it } from 'vitest'
import { reasonWording } from './reason-words.ts'

const time = (instant: string) => `<${instant}>`
const UNTIL = '2030-01-07T17:00:00.000Z'

const inThai = (error: Parameters<typeof reasonWording>[0]) => reasonWording(error, 'th', time)
const of = (words: unknown) =>
    inThai({ code: 'x', message: 'As stored.', hint: 'Do this.', words: words as never })

describe('a stored reason in the language of a channel', () => {
    it('says the message and the hint of a saying, each where it has one', () => {
        expect(of({ id: 'failure.claim_unconfirmed' })).toEqual({
            message: 'ฐานข้อมูลไม่ยืนยันว่าส่ง Run นี้ได้ จึงยังไม่ได้ส่ง',
            hint: 'ตรวจฐานข้อมูล แล้วขอรันอีกครั้ง'
        })
        expect(of({ id: 'failure.connection_off', params: { name: 'CI' } })).toEqual({
            message: 'Connection `CI` ปิดอยู่ จึงยังไม่ได้ส่ง Run เปิด Connection แล้วเริ่ม Run ใหม่',
            hint: 'Do this.'
        })
    })

    it('writes a time as the channel reads it, a list as Thai does, and a value as it was given', () => {
        const frozen = said('failure.frozen', {
            params: { environment: '<users/all> **prod**', untilAt: UNTIL, why: 'Holiday' },
            message: 'Frozen.'
        })
        const ruled = said('failure.rule_matched', {
            params: { action: 'deploy', rules: ['one', 'two'] },
            message: 'A rule.'
        })

        expect(of(frozen.words).message).toContain(
            `Environment \`<users/all> **prod**\` อยู่ในช่วง Freeze ถึง <${UNTIL}> (Holiday)`
        )
        expect(of(ruled.words).message).toContain('(Rule one และ two)')
    })

    it('is as stored in English', () => {
        const error = { code: 'x', message: 'As stored.', words: { id: 'failure.claim_unconfirmed' } }

        expect(reasonWording(error, 'en', time)).toEqual({ message: 'As stored.', hint: undefined })
    })

    it.each<[string, unknown]>([
        ['no words', undefined],
        ['words of another shape', 'failure.claim_unconfirmed'],
        ['an id it does not know', { id: 'failure.from_the_future' }],
        ['an id that is a name of every object', { id: 'toString' }],
        ['an id that is a list', { id: ['failure.claim_unconfirmed'] }],
        ['an id in a joined text that is a list', { message: [{ id: ['failure.claim_unconfirmed'] }] }],
        ['an id that cannot be read as text', { id: { toString: null } }],
        ['a parameter that is missing', { id: 'failure.connection_off', params: {} }],
        ['a parameter of another type', { id: 'failure.release_rebuilt', params: { before: '1', now: 2 } }],
        ['a list that is none', { id: 'failure.rule_matched', params: { action: 'a', rules: 'one' } }],
        [
            'a time that cannot be read',
            { id: 'failure.frozen', params: { environment: 'prod', untilAt: 'soon', why: 'x' } }
        ],
        [
            'a word it does not list',
            { id: 'failure.template', params: { where: 'w', action: 'a', why: 'TPL999', not: 'sent' } }
        ]
    ])('is as stored with %s', (_name, words) => {
        expect(of(words)).toEqual({ message: 'As stored.', hint: 'Do this.' })
    })

    it('is as stored where writing it throws', () => {
        const words = { id: 'failure.put_off', params: { untilAt: UNTIL, minutes: 5 } }
        const error = { code: 'x', message: 'As stored.', words }

        expect(
            reasonWording(error, 'th', () => {
                throw new RangeError('No such zone')
            })
        ).toEqual({ message: 'As stored.', hint: undefined })
    })

    it('is as stored where reading the words throws at all', () => {
        const error = {
            code: 'x',
            message: 'As stored.',
            get words(): never {
                throw new TypeError('Damaged')
            }
        }

        expect(reasonWording(error, 'th', time)).toEqual({ message: 'As stored.', hint: undefined })
    })

    it('says a joined text whole, with somebody else’s sentence as it was, or not at all', () => {
        const ours = { id: 'failure.connection_off', params: { name: 'CI' } }

        expect(of({ message: [ours, { english: 'GitHub said no.' }] }).message).toMatch(
            /^Connection `CI` ปิดอยู่ .* GitHub said no\.$/
        )
        for (const message of [
            [ours, { id: 'failure.from_the_future' }],
            [{ english: 'GitHub said no.' }],
            [null]
        ])
            expect(of({ message }).message).toBe('As stored.')
    })
})
