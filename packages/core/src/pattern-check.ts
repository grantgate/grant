// SPDX-License-Identifier: Apache-2.0
// Every `pattern` and glob a config holds, compiled as it will be where it is used (CFG-306, .plan/07 §7.1):
// one that cannot be is to be refused at publish, not at the first announce or run.

import type { ProjectConfig, Segment } from '@grantgate/config-model'
import { ExpressionError, globToRe2, re2GroupNames } from '@grantgate/expression'
import { isUnbound } from './executor-check.ts'

export interface PatternReading {
    refused: Array<{ pointer: Segment[]; message: string }>
    /** The inputs whose default is not to be judged by their pattern, as `action.input` by position. */
    unread: Set<string>
}

type Attempt<T> = { value: T } | { error: ExpressionError }

/** What `run` answers, or why it was refused. An error of any other kind is a bug, and is thrown on. */
function attempt<T>(run: () => T): Attempt<T> {
    try {
        return { value: run() }
    } catch (error) {
        if (error instanceof ExpressionError) return { error }

        throw error
    }
}

/** What to do about a regex that is refused, by RE2's own reason where it has one. */
function regexDetail(pattern: string, { message, reason }: ExpressionError): string {
    // A refusal without a reason, such as of a size, says why itself.
    if (reason === undefined) return message

    // The reason ends with the part RE2 stopped at, unless that is the whole pattern. Reading from left to
    // right, it has told the escapes and the sets apart.
    const [, said = reason, part = pattern] = /^(.*?) `(.*)`$/.exec(reason) ?? []

    if (/^\(\?<?[=!]/.test(part)) {
        return 'RE2 has no lookahead or lookbehind, such as `(?=…)`; write the pattern without it'
    }
    if (said === 'invalid escape sequence' && /^\\[1-9k]/.test(part)) {
        return 'RE2 has no backreferences, such as `\\1`; write out again what is to be matched again'
    }

    const [count, least, most] = /^\{(\d+)(?:,(\d*))?\}/.exec(part) ?? []

    // Counts in the right order are refused for their number only.
    if (said === 'invalid repeat count' && count && !(most && Number(most) < Number(least))) {
        return `\`${count}\` asks for too many repeats: RE2 takes at most 1000, repeats inside repeats multiplied`
    }

    return `RE2 reports ${reason}; correct the pattern`
}

function globDetail({ code, message, reason }: ExpressionError): string {
    // Only a bracket that is not closed is refused before the regex of a glob is compiled.
    if (code === 'EXP-403') return 'a `[` has no `]` after it; close it, or write `[[]` for a `[` itself'
    // All else in a glob is taken as written, so what RE2 cannot read is a set.
    if (reason !== undefined) {
        return 'what stands between `[` and `]` is no set of characters, such as `[a-z]` or `[!0-9]`'
    }
    if (message.startsWith('Regex is longer than')) {
        return 'this glob is too long: the regex it makes may have at most 512 characters; write a shorter one'
    }

    return message
}

/** `requireBound` is false where placeholders may still be bound: a pattern that is one is left unread. */
export function readPatterns(config: ProjectConfig, requireBound: boolean): PatternReading {
    const refused: PatternReading['refused'] = []
    const unread = new Set<string>()
    /** What each regex came to, so that none that is refused is compiled twice. */
    const compiled = new Map<string, Attempt<string[]>>()

    const cannot = (pointer: Segment[], detail: string) =>
        refused.push({ pointer, message: `This pattern can't be read: ${detail}.` })

    /** The named groups of `regex` or its refusal. */
    const compile = (regex: string) => {
        const read = compiled.get(regex) ?? attempt(() => re2GroupNames(regex))

        compiled.set(regex, read)

        return read
    }
    // Read as text, a value still to be bound would be judged for what it is not.
    const unbound = (pattern: string) => !requireBound && isUnbound(pattern)

    const regex = (pointer: Segment[], pattern: string) => {
        const read = unbound(pattern) ? undefined : compile(pattern)

        if (read && 'error' in read) cannot(pointer, regexDetail(pattern, read.error))

        return read
    }
    const glob = (pointer: Segment[], pattern: string) => {
        if (unbound(pattern)) return

        const translated = attempt(() => globToRe2(pattern))
        const read = 'error' in translated ? translated : compile(translated.value)

        if (read && 'error' in read) cannot(pointer, globDetail(read.error))
    }

    for (const [t, type] of config.releaseTypes.entries()) {
        const at = (...rest: Segment[]): Segment[] => ['releaseTypes', t, ...rest]
        const { tagPattern, branches, paths } = type.matching
        const tag = tagPattern.syntax === 'regex' ? regex : glob

        tag(at('matching', 'tagPattern', 'value'), tagPattern.value)
        for (const [b, branch] of branches.entries()) glob(at('matching', 'branches', b), branch)
        for (const [p, path] of paths.entries()) glob(at('matching', 'paths', p), path)

        if (type.version.scheme === 'regex') {
            const pointer = at('version', 'pattern')
            const read = regex(pointer, type.version.pattern)

            // Reading the document checks the text for a named group; RE2 knows which groups there are.
            if (read && 'value' in read && !read.value.some((name) => name === 'major' || name === 'value')) {
                cannot(
                    pointer,
                    'RE2 finds no group named `major` or `value` in it, so no tag would have a version; write one, such as `(?P<major>\\d+)`'
                )
            }
        }

        if (type.enrich.issues.pattern !== null) {
            regex(at('enrich', 'issues', 'pattern'), type.enrich.issues.pattern)
        }
    }

    for (const [a, action] of config.actions.entries()) {
        for (const [i, input] of action.inputs.entries()) {
            const { pattern } = input.validation

            if (pattern === undefined) continue

            const read = regex(['actions', a, 'inputs', i, 'validation', 'pattern'], pattern)

            if (!read || 'error' in read) unread.add(`${a}.${i}`)
        }
    }

    return { refused, unread }
}
