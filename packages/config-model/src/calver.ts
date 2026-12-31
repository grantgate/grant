// SPDX-License-Identifier: Apache-2.0
// The tokens of a calverFormat (.plan/03 §7.4). Shared by publish-time validation and by core, which builds
// the RE2 pattern a tag is read with, so a format that publishes is a format core can read unambiguously.

import { said, type Words } from '@grantgate/words'

/** What a token stands for. A format has each role at most once; versions sort by role in this order. */
export const CALVER_ROLES = ['year', 'month', 'day', 'minor', 'micro'] as const
export type CalverRole = (typeof CALVER_ROLES)[number]

export interface CalverToken {
    name: string
    role: CalverRole
    /** RE2 for the digits; `fixed` tokens always have the same width. */
    digits: string
    fixed: boolean
}

/** Longest first, so `YYYY` is not read as two `YY`. */
const TOKENS: readonly CalverToken[] = [
    { name: 'YYYY', role: 'year', digits: '\\d{4}', fixed: true },
    { name: 'MINOR', role: 'minor', digits: '\\d{1,10}', fixed: false },
    { name: 'MICRO', role: 'micro', digits: '\\d{1,10}', fixed: false },
    { name: 'YY', role: 'year', digits: '\\d{2}', fixed: true },
    { name: '0M', role: 'month', digits: '\\d{2}', fixed: true },
    { name: 'MM', role: 'month', digits: '\\d{1,2}', fixed: false },
    { name: '0D', role: 'day', digits: '\\d{2}', fixed: true },
    { name: 'DD', role: 'day', digits: '\\d{1,2}', fixed: false }
]

/** The fixed-width token that can stand in for a varying one; MINOR and MICRO have none. */
const FIXED_WIDTH: Readonly<Record<string, string>> = { MM: '0M', DD: '0D' }

export type CalverPart = { token: CalverToken } | { literal: string }

export type CalverFormat = { ok: true; parts: CalverPart[] } | { ok: false; message: string; words: Words }

const isDigit = (part: CalverPart | undefined) =>
    part !== undefined && ('token' in part || /^\d/.test(part.literal))

/**
 * The format as tokens and literal characters, or why it cannot be read: no token, a role given twice
 * (`YYYY.YY`), or a token of varying width next to another number (`MINORMICRO`, `YYYYMMDD`), where the
 * split between the two would be a guess.
 */
export function parseCalverFormat(format: string): CalverFormat {
    const parts: CalverPart[] = []

    for (let i = 0; i < format.length; ) {
        const token = TOKENS.find((candidate) => format.startsWith(candidate.name, i))

        if (token) {
            parts.push({ token })
            i += token.name.length
        } else {
            parts.push({ literal: format[i] as string })
            i += 1
        }
    }

    // A letter outside a token is a typo or a token Grant does not know (`OD`, `WW`, `0Y`, a lone `M`):
    // kept as a literal it would make the format match no tag, so it is refused here instead.
    const stray = parts.find((part) => 'literal' in part && /[A-Za-z]/.test(part.literal))

    if (stray && 'literal' in stray) {
        return {
            ok: false,
            ...said('CFG-103.calver_stray', {
                params: { literal: stray.literal },
                message: `has "${stray.literal}" outside a token: use YYYY, YY, MM, 0M, DD, 0D, MINOR or MICRO, with separators such as "." or "-" between them`
            })
        }
    }

    const tokens = parts.flatMap((part) => ('token' in part ? [part.token] : []))

    if (tokens.length === 0) {
        const message = 'has no token: use YYYY, YY, MM, 0M, DD, 0D, MINOR or MICRO'

        return { ok: false, ...said('CFG-103.calver_none', { message }) }
    }

    const twice = tokens.find(
        (token, index) => tokens.findIndex((other) => other.role === token.role) !== index
    )

    if (twice) {
        const { role } = twice

        return {
            ok: false,
            ...said('CFG-103.calver_twice', { params: { role }, message: `gives the ${role} twice` })
        }
    }

    for (const [index, part] of parts.entries()) {
        if (
            'token' in part &&
            !part.token.fixed &&
            (isDigit(parts[index - 1]) || isDigit(parts[index + 1]))
        ) {
            const { name } = part.token
            const fixed = FIXED_WIDTH[name]
            const message = `needs a separator such as "." next to ${name}`
            const named = fixed
                ? said('CFG-103.calver_separator_fixed', {
                      params: { token: name, fixed },
                      message: `${message}, or ${fixed} for a two-digit one`
                  })
                : said('CFG-103.calver_separator', { params: { token: name }, message })

            return { ok: false, ...named }
        }
    }

    return { ok: true, parts }
}
