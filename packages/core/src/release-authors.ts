// SPDX-License-Identifier: Apache-2.0
// Who wrote a release, as its announce names them (.plan/10 §8.1, 11 §17): a name, a login and how many
// commits, the most first. Grant keeps no email address: one written into a name or a login is cut out, and
// no other key of an entry is read.

import { sanitizeValue } from '@grantgate/card-model'
import type { FieldIssue } from './release-type.ts'

export interface ReleaseAuthor {
    name: string
    login: string | null
    /** 0 when the announce does not say: a card then shows the name alone (08 §6.3). */
    commits: number
}

export const MAX_AUTHORS = 100
export const MAX_AUTHOR_NAME = 200
export const MAX_AUTHOR_LOGIN = 100
export const MAX_AUTHOR_COMMITS = 1_000_000

/**
 * Whatever may be an address is cut whole, as a part of one is no better: `<ann lee@acme.com>` as git writes
 * it, one with a quoted part (`"ann lee"@acme.com`), and any word with something on both sides of an `@`
 * (`ann@buildhost`, `root@host.(none)`). Each match starts only where a part starts, so a long text is read
 * once.
 */
const EMAIL = /<[^<>@]*@[^<>]*>|(?<![^\s"])[^\s"]*"[^"]*"[^\s"@]*@\S*|(?<!\S)\S+@\S+/g

/** A name or login as kept: one line, nothing unseen, no email address, at most `max` characters. */
export function read(value: unknown, max: number) {
    const seen = typeof value === 'string' ? sanitizeValue(value) : ''
    const bare = seen.replace(EMAIL, ' ')
    const text = [...bare.replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim()

    return { text, email: bare !== seen }
}

/**
 * The authors an announce names, as a release keeps them: the most commits first, at most
 * {@link MAX_AUTHORS}. Never refuses: what cannot be kept is left out, and said.
 */
export function keptAuthors(given: readonly unknown[]): { authors: ReleaseAuthor[]; warnings: FieldIssue[] } {
    const authors: ReleaseAuthor[] = []
    let nameless = 0
    let emails = false
    let others = false

    for (const entry of given) {
        const { name, login, commits, ...rest } = (
            entry !== null && typeof entry === 'object' ? entry : {}
        ) as Record<string, unknown>
        const shown = read(name, MAX_AUTHOR_NAME)
        const account = read(login, MAX_AUTHOR_LOGIN)

        emails ||= shown.email || account.email
        others ||= Object.keys(rest).length > 0

        if (!shown.text && !account.text) {
            nameless += 1
            continue
        }

        authors.push({
            name: shown.text || account.text,
            login: account.text || null,
            commits:
                Number.isInteger(commits) && (commits as number) > 0
                    ? Math.min(commits as number, MAX_AUTHOR_COMMITS)
                    : 0
        })
    }

    // A stable sort: authors with as many commits as each other stay in the order sent.
    authors.sort((a, b) => b.commits - a.commits)

    const said = [
        emails && "an email address was left out of an author's name or login: Grant does not keep them",
        others && 'an author may carry name, login and commits: other keys were not kept',
        nameless > 0 && `${nameless} of the authors had no name or login and were left out`,
        authors.length > MAX_AUTHORS && `only the ${MAX_AUTHORS} authors with the most commits were kept`
    ]

    return {
        authors: authors.slice(0, MAX_AUTHORS),
        warnings: said.flatMap((message) => (message ? [{ field: 'authors', message }] : []))
    }
}

/** Two lists name the same authors, in whatever order they are written. */
export function sameAuthors(a: readonly ReleaseAuthor[], b: readonly ReleaseAuthor[]): boolean {
    const key = (list: readonly ReleaseAuthor[]) =>
        list
            .map((author) => JSON.stringify([author.name, author.login, author.commits]))
            .sort()
            .join('\n')

    return key(a) === key(b)
}
