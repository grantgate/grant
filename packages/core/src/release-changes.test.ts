// SPDX-License-Identifier: Apache-2.0
// What Grant keeps of the changes an announce lists, and of its build link.

import { describe, expect, it } from 'vitest'
import {
    changeEntry,
    isPlainLink,
    keptBuildUrl,
    keptChanges,
    MAX_CHANGE_ISSUES,
    MAX_CHANGE_MESSAGE,
    MAX_CHANGES,
    sameChanges
} from './release-changes.ts'

const one = (entry: unknown) => keptChanges([entry]).changes[0]
const messages = (given: unknown[]) => keptChanges(given).changes.map(({ message }) => message)
const said = (given: unknown[]) => keptChanges(given).warnings.map(({ message }) => message)
const none = {
    sha: '',
    authorName: null,
    authorLogin: null,
    prNumber: null,
    prUrl: null,
    issueKeys: [],
    committedAt: null
}

describe('the changes an announce lists', () => {
    it('keeps what a change says, newest first as sent', () => {
        const given = [
            {
                sha: ' ABCDEF0123 ',
                message: 'feat: add it\n\nA longer story.',
                author: { name: 'Ann', login: 'ann' },
                pr: 12,
                prUrl: 'https://git.acme.test/web/pull/12',
                issues: ['WEB-1', 'WEB-2', 'WEB-1'],
                committedAt: '2026-12-01T10:00:00+07:00'
            },
            'fix: the thing'
        ]

        expect(keptChanges(given)).toEqual({
            changes: [
                {
                    sha: 'abcdef0123',
                    message: 'feat: add it',
                    authorName: 'Ann',
                    authorLogin: 'ann',
                    prNumber: 12,
                    prUrl: 'https://git.acme.test/web/pull/12',
                    issueKeys: ['WEB-1', 'WEB-2'],
                    committedAt: new Date('2026-12-01T03:00:00Z')
                },
                { ...none, message: 'fix: the thing' }
            ],
            count: 2,
            warnings: []
        })
    })

    it('takes an author named by text, or by a login alone', () => {
        expect(one({ message: 'a', author: 'Bo' })).toMatchObject({ authorName: 'Bo', authorLogin: null })
        expect(one({ message: 'a', author: { login: 'cy' } })).toMatchObject({
            authorName: 'cy',
            authorLogin: 'cy'
        })
    })

    it.each([
        ['\n\n  fix: after blank lines\nbody', 'fix: after blank lines'],
        ['one\r\ntwo', 'one'],
        ['one\u2028two', 'one'],
        ['a\u202Eb\u200Bc\u0000d', 'abcd'],
        ['  spaced \t out  ', 'spaced out']
    ])('keeps the first line, with nothing unseen: %j', (message, kept) => {
        expect(one({ message })?.message).toBe(kept)
    })

    it('cuts a long line at whole characters', () => {
        const message = `x${'😀'.repeat(MAX_CHANGE_MESSAGE + 5)}`

        expect(one({ message })?.message).toBe(`x${'😀'.repeat(MAX_CHANGE_MESSAGE - 1)}`)
    })

    it.each([
        ['fix it (Jane <jane@acme.test>)', 'fix it (Jane )'],
        ['fix it by jane.doe+x@acme.co.uk', 'fix it by'],
        ['fix it <jane lee@acme.test>', 'fix it'],
        ['fix it <jane@buildhost>', 'fix it'],
        ['mail jane@acme.ไทย now', 'mail now'],
        ['mail jane@\u200Bacme.test now', 'mail now'],
        ['mail jane@acme.xn--p1ai now', 'mail now'],
        ['mail jane@acme.भारत now', 'mail now'],
        ['mail "jane lee"@acme.test now', 'mail now'],
        ['mail pat."ann lee".jr@acme.test now', 'mail pat. now'],
        ['say "hi" to "jane@acme.test" now', 'say "hi" to " " now']
    ])('keeps no email address in a message: %j', (message, kept) => {
        expect(one({ message })?.message).toBe(kept)
        expect(said([{ message }])).toEqual([expect.stringContaining('email')])
    })

    it.each([
        'ci: bump actions/checkout@v4',
        'chore: pkg@1.2.3 and @acme/web@2.0.0',
        'fix: ask @jane about it @ noon'
    ])('leaves what only looks a little like one: %j', (message) => {
        expect(one({ message })?.message).toBe(message)
    })

    it('keeps no email address written into an author or an issue', () => {
        const kept = keptChanges([
            {
                message: 'a',
                author: { name: 'Jane <jane@acme.test>', login: 'jane@acme.test' },
                issues: ['jane@acme.test', 'WEB-1']
            }
        ])

        expect(kept.changes[0]).toMatchObject({ authorName: 'Jane', authorLogin: null, issueKeys: ['WEB-1'] })
        expect(JSON.stringify(kept)).not.toContain('acme.test')
    })

    it('reads no other key, and does not repeat it', () => {
        const kept = keptChanges([
            { message: 'a', token: 'secret-value', author: { name: 'Ann', email: 'ann@acme.test' } }
        ])

        expect(kept.changes).toEqual([{ ...none, message: 'a', authorName: 'Ann' }])
        expect(kept.warnings).toEqual([{ field: 'changes', message: expect.stringContaining('other keys') }])
        expect(JSON.stringify(kept)).not.toContain('secret-value')
    })

    it.each([
        ['sha', 'not-a-sha'],
        ['sha', 7],
        ['pr', 0],
        ['pr', 1.5],
        ['pr', '12'],
        ['pr', 2_147_483_648],
        ['prUrl', 'http://git.acme.test/pull/1'],
        ['prUrl', 'javascript:alert(1)'],
        ['issues', 'WEB-1'],
        ['committedAt', '2026-12-01 10:00'],
        // The year in UTC is 0 or 10000, which not every database holds.
        ['committedAt', '0001-01-01T00:00:00+07:00'],
        ['committedAt', '9999-12-31T23:59:59-07:00'],
        ['prUrl', 'https://ann:secret@git.acme.test/pull/1'],
        ['prUrl', 'https://token@git.acme.test/pull/1'],
        ['issues', [7]],
        ['author', 7]
    ])('leaves out a %s of %j, and says so', (key, value) => {
        const kept = keptChanges([{ message: 'a', [key]: value }])

        expect(kept.changes).toEqual([{ ...none, message: 'a' }])
        expect(kept.warnings).toEqual([{ field: 'changes', message: expect.stringContaining('could not') }])
    })

    it('takes null as left out, without a word', () => {
        const nothing = {
            message: 'a',
            sha: null,
            author: null,
            pr: null,
            prUrl: null,
            issues: null,
            committedAt: null
        }

        expect(keptChanges([nothing])).toEqual({
            changes: [{ ...none, message: 'a' }],
            count: 1,
            warnings: []
        })
        expect(one({ message: 'a', sha: '', author: { name: '', login: null } })).toEqual({
            ...none,
            message: 'a'
        })
    })

    it('keeps at most a handful of issues', () => {
        const issues = Array.from({ length: MAX_CHANGE_ISSUES + 1 }, (_, at) => `WEB-${at}`)

        expect(one({ message: 'a', issues })?.issueKeys).toHaveLength(MAX_CHANGE_ISSUES)
        expect(said([{ message: 'a', issues }])).toEqual([expect.stringContaining('could not')])
    })

    it('leaves out what says nothing, and says how many', () => {
        const given = [null, 7, {}, '', '   ', { message: '\u200B' }, { sha: 'abcd' }, 'kept']

        expect(messages(given)).toEqual(['', 'kept'])
        expect(keptChanges(given).count).toBe(2)
        expect(said(given)).toEqual([expect.stringContaining('6 of the changes')])
    })

    it('keeps the first of too many, and counts them all', () => {
        const given = Array.from({ length: MAX_CHANGES + 2 }, (_, at) => `change ${at}`)
        const kept = keptChanges(given)

        expect(kept.changes).toHaveLength(MAX_CHANGES)
        expect(kept.changes[0]?.message).toBe('change 0')
        expect(kept.count).toBe(MAX_CHANGES + 2)
        expect(kept.warnings).toEqual([{ field: 'changes', message: expect.stringContaining('first') }])
    })

    it('takes the first line that says something once cleaned', () => {
        expect(one({ message: '\u200B\u202E\n \t\nfix: the real one\nmore' })?.message).toBe(
            'fix: the real one'
        )
        expect(keptChanges([{ message: '<jane@acme.test>\nfix: next' }]).changes[0]?.message).toBe(
            'fix: next'
        )
    })

    it.each([
        ['message', { message: 7, sha: 'abcd' }],
        ['author name', { message: 'a', author: { name: 7 } }],
        ['author login', { message: 'a', author: { name: 'Ann', login: ['ann'] } }],
        ['issue', { message: 'a', issues: ['WEB-1', 7] }]
    ])('says that a %s that is no text was left out', (_, entry) => {
        expect(said([entry])).toEqual([expect.stringContaining('could not')])
    })

    it.each([
        ['message', { message: 'x'.repeat(MAX_CHANGE_MESSAGE + 1) }],
        ['author name', { message: 'a', author: 'x'.repeat(201) }],
        ['author login', { message: 'a', author: { name: 'Ann', login: 'x'.repeat(101) } }],
        ['issue', { message: 'a', issues: ['x'.repeat(101)] }]
    ])('says that a long %s was cut', (_, entry) => {
        expect(said([entry])).toEqual([expect.stringContaining('cut')])
    })

    // A pattern that backtracks would not finish these within the test's time limit.
    it.each([
        ['one long word', 'a'.repeat(400_000)],
        ['one long address', `x@${'a.'.repeat(200_000)}1`],
        ['many signs', 'a@'.repeat(200_000)],
        ['open brackets', '<'.repeat(400_000)],
        ['an unclosed address', `<${'a@'.repeat(200_000)}`],
        ['many blanks', `${' '.repeat(400_000)}x`],
        ['many lines with nothing to see', `${'\u200B\n'.repeat(200_000)}x`],
        ['many quotes', '"a"'.repeat(150_000)],
        ['an open quote', `"${'a '.repeat(200_000)}`],
        ['a quoted word before a long one', ` "a"${'b'.repeat(400_000)}`]
    ])('reads %s once', (_, message) => {
        expect(one({ message })?.message.length).toBeLessThanOrEqual(2 * MAX_CHANGE_MESSAGE)
    })

    it('reads back from its own entry as it was', () => {
        const [change] = keptChanges([
            {
                sha: 'abcdef1',
                message: 'fix: a thing',
                author: { login: 'cy' },
                pr: 3,
                prUrl: 'https://git.acme.test/web/pull/3',
                issues: ['WEB-9'],
                committedAt: '2026-12-01T10:00:00Z'
            }
        ]).changes
        const [bare] = keptChanges(['bare']).changes

        for (const each of [change, bare]) {
            if (!each) throw new Error('nothing was kept')
            expect(keptChanges([JSON.parse(JSON.stringify(changeEntry(each)))])).toEqual({
                changes: [each],
                count: 1,
                warnings: []
            })
        }
        expect(changeEntry(bare as NonNullable<typeof bare>)).toEqual({ message: 'bare' })
    })
})

describe('sameChanges', () => {
    const list = (...given: unknown[]) => keptChanges(given)

    it('minds what is kept, its order and how many there are', () => {
        const a = { message: 'a', committedAt: '2026-12-01T10:00:00Z' }

        expect(sameChanges(list(a, 'b'), list(a, 'b'))).toBe(true)
        expect(sameChanges(list('a', 'b'), list('b', 'a'))).toBe(false)
        expect(sameChanges(list('a'), list('a', 'b'))).toBe(false)
        expect(sameChanges(list(a), list({ ...a, committedAt: '2026-12-02T10:00:00Z' }))).toBe(false)
        expect(sameChanges({ ...list('a'), count: 501 }, list('a'))).toBe(false)
    })
})

describe('the build link', () => {
    it('is an https URL, trimmed', () => {
        expect(keptBuildUrl(' https://ci.acme.test/runs/1 ')).toBe('https://ci.acme.test/runs/1')
    })

    it.each([
        undefined,
        null,
        '',
        7,
        'http://ci.acme.test',
        'javascript:alert(1)',
        'https://a b',
        'https://ann:secret@ci.acme.test/1',
        'https://token@ci.acme.test/1',
        'https://%'
    ])('is nothing for %j', (value) => {
        expect(keptBuildUrl(value)).toBeNull()
    })
})

describe('a plain link', () => {
    it.each([
        'https://ci.acme.test/runs/1?step=2#log',
        'http://ci.acme.test:8080/a%20b',
        'https://ci.acme.test/@scope/package',
        'https://ci.acme.test/งาน/1'
    ])('is one such as %j', (url) => {
        expect(isPlainLink(url)).toBe(true)
    })

    it.each([
        ['a user name and a password', 'https://sam:hunter2@ci.acme.test/1'],
        ['a user name', 'https://sam@ci.acme.test/1'],
        ['a space', 'https://ci.acme.test/a b'],
        ['an angle bracket', 'https://ci.acme.test/<1>'],
        ['a double quote', 'https://ci.acme.test/"1'],
        ['a bidirectional override', 'https://ci.acme.test/\u202Egnp.exe'],
        ['a zero-width space', 'https://ci.acme\u200B.test/1'],
        ['a line break', 'https://ci.acme.test/1\n'],
        ['half a character', 'https://ci.acme.test/\uD800'],
        ['no address', 'runs/1']
    ])('is not one with %s', (_, url) => {
        expect(isPlainLink(url)).toBe(false)
    })
})
