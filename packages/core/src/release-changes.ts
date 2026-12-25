// SPDX-License-Identifier: Apache-2.0
// What is in a release, as its announce lists it (.plan/10 §8.3), and the link to the run that built it.
// Both are text from outside. Of a message only the first line is kept, with nothing unseen in it; no email
// address is kept in names and messages, and no other key of an entry is read.

import { sanitizeValue } from '@grantgate/card-model'
import { parseTimestamp } from '@grantgate/expression'
import { read as keptName, MAX_AUTHOR_LOGIN, MAX_AUTHOR_NAME } from './release-authors.ts'
import { type FieldIssue, hasHiddenChars, isHttpsUrl } from './release-type.ts'

/** The WHATWG parser that Node, Workers and browsers all have; core takes the types of none of them. */
const { URL } = globalThis as unknown as {
    URL: new (url: string) => { username: string; password: string }
}

export interface KeptChange {
    /** Lowercase hex; empty for a change that was sent as a line of text. */
    sha: string
    message: string
    authorName: string | null
    authorLogin: string | null
    prNumber: number | null
    prUrl: string | null
    issueKeys: string[]
    committedAt: Date | null
}

export interface ChangeList {
    /** Newest first, as sent: at most {@link MAX_CHANGES}. */
    changes: KeptChange[]
    /** How many there are, which may be more than are kept. */
    count: number
}

export const MAX_CHANGES = 500
export const MAX_CHANGE_MESSAGE = 1000
export const MAX_CHANGE_ISSUES = 20
const MAX_ISSUE_KEY = 100
const MAX_PR_NUMBER = 2_147_483_647

/**
 * An address in a message: `<…@…>`, `name@domain.tld` or `"a name"@domain.tld`. Narrower than for a name, so
 * that `actions/checkout@v4` and `pkg@1.2.3` stay. Each match starts only where a part starts, so a long line
 * is read once.
 */
const ADDRESS =
    /<[^<>@]*@[^<>]*>|(?:(?<![^\s<>()[\],;:'@.=])"[^"]*"[^\s<>()[\],;:"'@]*|(?<![^\s<>()[\],;:"'@])[^\s<>()[\],;:"'@]+)@[^\s<>()[\],;:"'@]+\.\p{L}[\p{L}\p{M}][\p{L}\p{M}\p{N}-]*/gu

const LINE = /[^\n\r\u2028\u2029]+/g

/** Cut by code point, so that a character of two halves is never cut through. */
function cutTo(text: string, max: number) {
    const points = [...text]

    return { text: points.slice(0, max).join('').trim(), cut: points.length > max }
}

/**
 * The first line that says something once cleaned: nothing unseen, no email address, at most
 * {@link MAX_CHANGE_MESSAGE} characters.
 */
function firstLine(value: unknown) {
    let email = false

    for (const [line] of (typeof value === 'string' ? value : '').matchAll(LINE)) {
        const seen = sanitizeValue(line)
        const bare = seen.replace(ADDRESS, ' ')
        const said = bare.replace(/\s+/g, ' ').trim()

        email ||= bare !== seen
        if (said) return { ...cutTo(said, MAX_CHANGE_MESSAGE), email }
    }

    return { text: '', cut: false, email }
}

/** A name, a login or an issue key, read as an author's name is and cut to `max`. */
function short(value: unknown, max: number) {
    const { text, email } = keptName(value, Number.POSITIVE_INFINITY)

    return { ...cutTo(text, max), email }
}

/**
 * Whether a link of a report may be kept and shown: an address with no user name or password in it, and no
 * white space, angle bracket, double quote, hidden character or broken Unicode to mislead whoever reads it.
 */
export function isPlainLink(url: string): boolean {
    if (/[\s<>"]/.test(url) || hasHiddenChars(url)) return false

    try {
        const { username, password } = new URL(url)

        return !username && !password
    } catch {
        return false
    }
}

/** A link as it is kept: an https URL that carries no user name or password, or none. */
export function keptBuildUrl(value: unknown): string | null {
    const url = typeof value === 'string' ? value.trim() : ''

    if (!isHttpsUrl(url)) return null

    try {
        const { username, password } = new URL(url)

        return username || password ? null : url
    } catch {
        return null
    }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)

const given = (value: unknown) => value !== undefined && value !== null && value !== ''
const notText = (value: unknown) => given(value) && typeof value !== 'string'

/** The year in UTC that every database holds: an offset can put an RFC 3339 time outside it. */
const heldYear = (at: Date) => at.getUTCFullYear() >= 1 && at.getUTCFullYear() <= 9999

/** One entry: a line of text, or an object. What it could not keep is noted in `told`. */
function changeOf(entry: unknown, told: Record<'emails' | 'others' | 'unusable' | 'cut', boolean>) {
    const { message, sha, author, pr, prUrl, issues, committedAt, ...rest } = isObject(entry)
        ? entry
        : { message: entry }
    const who = isObject(author) ? author : { name: author }
    const { name, login, ...more } = who
    const line = firstLine(message)
    const shown = short(name, MAX_AUTHOR_NAME)
    const account = short(login, MAX_AUTHOR_LOGIN)
    const hex = typeof sha === 'string' && /^[0-9a-f]{4,64}$/i.test(sha.trim()) ? sha.trim() : ''
    const number = Number.isInteger(pr) && (pr as number) >= 1 && (pr as number) <= MAX_PR_NUMBER
    const link = keptBuildUrl(prUrl)
    const sent = Array.isArray(issues) ? issues : []
    const keys = sent.map((issue) => short(issue, MAX_ISSUE_KEY))
    const issueKeys = [...new Set(keys.flatMap(({ text }) => (text ? [text] : [])))]
    const parsed = typeof committedAt === 'string' ? parseTimestamp(committedAt) : undefined
    const at = parsed && heldYear(parsed) ? parsed : undefined

    told.emails ||= line.email || shown.email || account.email || keys.some(({ email }) => email)
    told.cut ||= line.cut || shown.cut || account.cut || keys.some(({ cut }) => cut)
    told.others ||= Object.keys(rest).length > 0 || Object.keys(more).length > 0
    told.unusable ||=
        // Alone, a message that is no text leaves a change that says nothing, which is counted below.
        (Boolean(hex) && notText(message)) ||
        notText(name) ||
        notText(login) ||
        sent.some(notText) ||
        (given(sha) && !hex) ||
        (given(pr) && !number) ||
        (given(prUrl) && !link) ||
        (given(issues) && !Array.isArray(issues)) ||
        issueKeys.length > MAX_CHANGE_ISSUES ||
        (given(committedAt) && !at) ||
        (given(author) && !isObject(author) && typeof author !== 'string')

    // A change that says neither what it is nor which commit it is says nothing.
    if (!line.text && !hex) return undefined

    return {
        sha: hex.toLowerCase(),
        message: line.text,
        authorName: shown.text || account.text || null,
        authorLogin: account.text || null,
        prNumber: number ? (pr as number) : null,
        prUrl: link,
        issueKeys: issueKeys.slice(0, MAX_CHANGE_ISSUES),
        committedAt: at ?? null
    } satisfies KeptChange
}

/**
 * The changes an announce lists, as a release keeps them: the first {@link MAX_CHANGES}, and how many there
 * are. Never refuses: what cannot be kept is left out, and said.
 */
export function keptChanges(list: readonly unknown[]): ChangeList & { warnings: FieldIssue[] } {
    const told = { emails: false, others: false, unusable: false, cut: false }
    const changes: KeptChange[] = []
    let count = 0

    for (const entry of list) {
        const change = changeOf(entry, told)

        if (!change) continue

        count += 1
        if (changes.length < MAX_CHANGES) changes.push(change)
    }

    const nothing = list.length - count
    const said = [
        told.emails && 'an email address was left out of a change: Grant does not keep them',
        told.others &&
            'a change may carry message, sha, author (name and login), pr, prUrl, issues and committedAt: other keys were not kept',
        told.unusable &&
            `a value of a change could not be used and was left out: message, names and issues are text (at most ${MAX_CHANGE_ISSUES} issues), sha is hex, pr a number, prUrl https with no user name, committedAt RFC 3339`,
        told.cut && 'a long text of a change was cut to its limit',
        nothing > 0 && `${nothing} of the changes had no message or sha and were left out`,
        count > MAX_CHANGES && `only the first ${MAX_CHANGES} changes were kept`
    ]

    return {
        changes,
        count,
        warnings: said.flatMap((message) => (message ? [{ field: 'changes', message }] : []))
    }
}

/** A change as an announce sends it, which {@link keptChanges} reads back as it is. */
export function changeEntry(change: KeptChange) {
    const { sha, message, authorName, authorLogin, prNumber, prUrl, issueKeys, committedAt } = change

    return {
        message,
        ...(sha && { sha }),
        ...(authorName && {
            author: { name: authorName, ...(authorLogin && { login: authorLogin }) }
        }),
        ...(prNumber !== null && { pr: prNumber }),
        ...(prUrl && { prUrl }),
        ...(issueKeys.length > 0 && { issues: issueKeys }),
        ...(committedAt && { committedAt: committedAt.toISOString() })
    }
}

/** Two lists say the same: what is kept of each change, in the same order, and how many there are. */
export function sameChanges(a: ChangeList, b: ChangeList): boolean {
    const key = ({ changes, count }: ChangeList) =>
        JSON.stringify([count, changes.map((change) => Object.entries(changeEntry(change)).sort())])

    return key(a) === key(b)
}
