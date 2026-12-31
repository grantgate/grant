// SPDX-License-Identifier: Apache-2.0
// Compiled patterns: what compiling one takes, what it holds, and which are kept. All of it leans on how re2js
// 2.10.0 works inside, so on an update check what re2-library.test.ts and costs.test.ts hold: the one-pass form
// is built only of a program that starts by asserting the start of the text (OnePass.compile); RE2 refuses a
// pattern before it writes out what it repeats; matcher() searches without the lazy DFA, reset() frees what a
// search keeps, and a search without an anchor keeps no more than 32 automata of a pattern's words
// (Prefilter); and the weights in held() and the count of programBound() still cover what a pattern comes to.

import { said, type Words } from '@grantgate/words'
import { type Matcher, RE2JS, RE2JSSyntaxException } from 're2js'
import { payFor, payForSearch } from './compile-cap.ts'
import { ExpressionError } from './issues.ts'

export const MAX_PATTERN = 512

/** Only dozens of large counted repetitions come to a program this large. */
const MAX_PROGRAM = 100_000

/** What the kept patterns may hold, as held() counts it: one is under half of this at the most. */
const MAX_KEPT = 1e8
interface Kept {
    compiled: RE2JS
    /** Groups in front of the pattern that are not its own. */
    added: number
    /** programBound() of the pattern. */
    bound: number
    bytes: number
}
const kept = new Map<string, Kept>()
let total = 0

/**
 * What refused each pattern that is no regex or too large, so that it is not compiled again to be refused
 * again: a refusal can take as long as a compile, and many conditions may hold the same one. As many as
 * patterns are kept, each a few KB at the most.
 */
const refusals = new Map<string, { message: string; words?: Words; reason?: string; wasAllowed?: true }>()

/** Keeps a refusal that the text alone makes: RE2's own, or of a size. */
function remember(pattern: string, { message, words, reason, wasAllowed }: ExpressionError): void {
    if (reason === undefined && !wasAllowed) return

    if (refusals.size >= 1000) refusals.delete(refusals.keys().next().value as string)

    refusals.set(pattern, {
        message,
        ...(words && { words }),
        ...(reason !== undefined && { reason }),
        ...(wasAllowed && { wasAllowed })
    })
}

// A class as RE2 reads it: a `]` may come first, then each item is a named class, a class escape, or a
// character, `[` too, with the range that it begins, so that `[+-[:a:]` is a whole class: `+` to `[`, then `:`,
// `a` and `:`. One that nothing ends takes the rest, so that none of it is read again.
const CHARACTER = String.raw`(?:\\x\{[0-9A-Fa-f]*\}|\\x[\s\S]{2}|\\[0-7]{1,3}|\\[\s\S]|[^\\])`
const RANGE_END = String.raw`(?:-(?!\])${CHARACTER})?`
const ITEM = String.raw`\[:\^?[a-z]*:\]|\\[dDsSwW]|\\[pP](?:\{[^}]*\}|[\s\S])|(?!\])${CHARACTER}${RANGE_END}`
const CLASS = String.raw`\[\^?(?:\]${RANGE_END})?(?:${ITEM})*(?:\]|\\?$)`

/**
 * The parts of a pattern that are not one character or class each: \Q…\E, (?flags), the start and the end of
 * a group, a repetition, `|` and an assertion. Everything else is matched as RE2 reads it, escape by escape.
 */
const TOKENS = new RegExp(
    [
        String.raw`\\Q(?<quoted>[\s\S]*?)(?:\\E|$)`,
        String.raw`(?<flags>\(\?[imsU-]*\))|(?<group>\(\?[imsU-]*:)|(?<capture>\((?:\?P?<\w*>)?)|(?<close>\))`,
        String.raw`\{(?<min>0|[1-9]\d*)(?<comma>,(?<max>0|[1-9]\d*)?)?\}\??|(?<operator>[*+?])\??`,
        String.raw`(?<bar>\|)|(?<assertion>[$^]|\\[bBAz])`,
        CLASS,
        String.raw`\\(?:x\{[0-9A-Fa-f]*\}|x[\s\S]{2}|[pP](?:\{[^}]*\}|[\s\S])|[0-7]{1,3}|[\s\S])|[\s\S]`
    ].join('|'),
    'gu'
)

type Token = Partial<
    Record<
        | 'quoted'
        | 'flags'
        | 'group'
        | 'capture'
        | 'close'
        | 'min'
        | 'comma'
        | 'max'
        | 'operator'
        | 'bar'
        | 'assertion',
        string
    >
>

/** A part of a pattern: the instructions it comes to, and whether it is one character or class. */
interface Item {
    size: number
    one: boolean
}

/** What the items of one alternative come to together. */
const concatenated = (items: Item[]): Item =>
    items.length === 1
        ? (items[0] as Item)
        : { size: items.reduce((sum, { size }) => sum + size, 0), one: false }

/** Whether RE2 makes one of two neighbours: of one character or class each, or of nothing each. */
const merged = (a: Item[], b: Item[]) =>
    (a.length === 0 && b.length === 0) || (a.length === 1 && b.length === 1 && !!a[0]?.one && !!b[0]?.one)

/** What the alternatives of one group come to together. */
function alternated(alternatives: Item[][]): Item {
    const apart = alternatives.filter((each, index) => {
        const before = alternatives[index - 1]

        return !before || !merged(before, each)
    })
    const all = apart.map(concatenated)

    return all.length === 1
        ? (all[0] as Item)
        : // One instruction for an empty one, one between each and the next, and one more for what RE2 writes
          // when it shares how two begin and nothing is left of one.
          { size: all.reduce((sum, { size }) => sum + Math.max(size, 1), 2 * (all.length - 1)), one: false }
}

/** What `item` comes to when it is repeated as `token` says. */
function repeated(item: Item, { operator, min, comma, max }: Token): Item {
    // Nothing is nothing however often.
    if (item.size === 0) return item

    if (operator) return { size: item.size + (operator === '*' ? 2 : 1), one: false }

    const least = Number(min)
    const most = max === undefined ? least : Number(max)

    // RE2 refuses a count over 1000, which compiling it says.
    if (least > 1000 || most > 1000) return item

    // Written out, with an instruction to take it or leave it for each that may be left, or two to go on.
    return comma && max === undefined
        ? { size: Math.max(least, 1) * item.size + 2, one: false }
        : { size: most * item.size + Math.max(most - least, 0), one: false }
}

/**
 * No fewer than the instructions `pattern` compiles to, from its text, before anything is built. What RE2
 * shares between alternatives that begin alike is not taken off. Where the text is misread the count may be
 * short: what is compiled is counted again, which is what makes the limit certain.
 */
export function programBound(pattern: string): number {
    const outer: { alternatives: Item[][]; capture: boolean }[] = []
    let group = { alternatives: [[]] as Item[][], capture: false }

    /** Makes the group being read an item of the one around it, `around`. */
    const close = (around: typeof group) => {
        const within = alternated(group.alternatives)
        const item = group.capture ? { size: Math.max(within.size, 1) + 2, one: false } : within

        group = around
        group.alternatives.at(-1)?.push(item)
    }

    for (const match of pattern.matchAll(TOKENS)) {
        const token = match.groups as Token
        const items = group.alternatives.at(-1) as Item[]

        if (token.flags !== undefined) continue

        if (token.group !== undefined || token.capture !== undefined) {
            outer.push(group)
            group = { alternatives: [[]], capture: token.capture !== undefined }
        } else if (token.close !== undefined) {
            const around = outer.pop()

            // A `)` that closes nothing makes no regex.
            if (around) close(around)
        } else if (token.bar !== undefined) {
            group.alternatives.push([])
        } else if (token.quoted !== undefined) {
            // One for each character of what is quoted; nothing quoted leaves what was before to repeat.
            for (const _ of token.quoted) items.push({ size: 1, one: true })
        } else if (token.operator !== undefined || token.min !== undefined) {
            const last = items.pop()

            if (last) items.push(repeated(last, token))
        } else {
            items.push({ size: 1, one: token.assertion === undefined })
        }
    }

    // What a group that nothing closes holds counts all the same.
    for (let around = outer.pop(); around; around = outer.pop()) close(around)

    // With the two that begin and end a program.
    return Math.max(alternated(group.alternatives).size, 1) + 2
}

/** The Unicode classes `pattern` writes, `\p` and `\P`: thousands of numbers, where another has a few. */
const unicodeClasses = (pattern: string) =>
    pattern.match(/\\[\s\S]/g)?.filter((each) => each === '\\p' || each === '\\P').length ?? 0

/** What the group around a pattern adds to its program. */
const GROUP_INSTRUCTIONS = 3

/**
 * Throws what RE2 says of a pattern it does not take, without writing out what it repeats. A class of no name
 * after the pattern stops RE2: if that is what it says, it could read all before. A `)` in front of the class
 * lets it get that far only where a group of the pattern is open, which it says before it writes anything.
 */
function checkText(pattern: string): void {
    // Longer than the pattern, so that no part of it is this.
    const end = `\\p{${'_'.repeat(pattern.length)}}`
    const readsTo = (more: string) => {
        try {
            // \Q\E ends a quote that nothing ended, and is nothing elsewhere.
            RE2JS.compile(`${pattern}\\Q\\E${more}${end}`)
        } catch (error) {
            return error instanceof RE2JSSyntaxException && error.getPattern() === end
        }

        return false
    }

    if (!readsTo('') || readsTo(')')) RE2JS.compile(pattern)
}

/** `pattern` compiled in a group, behind an empty one, so that re2js builds no second form of it. */
function inGroup(pattern: string): RE2JS {
    try {
        return RE2JS.compile(`()(?:${pattern})`)
    } catch {
        // It is a regex, so this is a `\Q` that nothing ends, which quoted the `)` too.
        return RE2JS.compile(`()(?:${pattern}\\E)`)
    }
}

/**
 * Why RE2 refuses a pattern, in its words and with what it points at, unless that is all of what it was given.
 * One short line, whatever the pattern holds.
 */
function refusal(error: unknown, ...wholes: string[]): string | undefined {
    if (!(error instanceof RE2JSSyntaxException)) return undefined

    const part = error.getPattern()
    const said = error.getDescription()
    const line = (part && !wholes.includes(part) ? `${said} \`${part}\`` : said).replace(
        /[\p{Cc}\p{Zl}\p{Zp}]/gu,
        ' '
    )

    // 70 characters, none cut in half, which a message that is cut in its middle (cel.ts) still has room for.
    return line.replace(/^(.{68}).{3,}$/u, '$1…`')
}

export const TOO_LARGE =
    'Regex is too large: with its counted repetitions, such as {1000}, it counts as more than 100,000 steps, ' +
    'alternatives that begin alike each in full; use smaller counts'

const tooLarge = () =>
    Object.assign(
        new ExpressionError('EXP-130', said('EXP-130.too_large', { message: TOO_LARGE })),
        // It was taken before there was a limit.
        { wasAllowed: true as const }
    )

function compile(pattern: string): Omit<Kept, 'bytes'> {
    // Before anything is built: 512 characters can make a program of hundreds of megabytes.
    const bound = programBound(pattern)
    const large = bound > MAX_PROGRAM
    // Of a pattern that starts by asserting the start of the text, which only `^` and `\A` can write, re2js
    // builds a second form, which searches long texts faster and copies each character class into every
    // instruction: megabytes, which nothing here could count. No pattern gets one: one that could write either
    // is compiled behind an empty group, its own in another. A `^` right after `[` writes no start.
    const added = /(?<!\[)\^|\\A/.test(pattern) ? 1 : 0
    // RE2 alone says what is a regex. One to be put in a group it reads behind an empty alternative first: as
    // by itself, so that a `)` cannot close that group, and with no second form either.
    const asked = added && !large ? `()|${pattern}` : pattern
    let compiled: RE2JS | undefined

    try {
        // One that is not a regex at all is refused as that, however large its text says it would be.
        if (large) checkText(pattern)
        else {
            compiled = RE2JS.compile(asked)

            if (added) compiled = inGroup(pattern)
        }
    } catch (error) {
        const reason = refusal(error, pattern, asked)
        const invalid = `\`${pattern}\` is not a valid RE2 regex`
        const written = reason
            ? said('EXP-130.regex_reason', { params: { pattern, reason }, message: `${invalid}: ${reason}` })
            : said('EXP-130.regex', { params: { pattern }, message: invalid })

        throw Object.assign(new ExpressionError('EXP-130', written), { reason })
    }

    // In case the count from the text was short: nothing larger is kept.
    if (!compiled || compiled.programSize() - GROUP_INSTRUCTIONS * added > MAX_PROGRAM) throw tooLarge()

    return { compiled, added, bound }
}

/**
 * No less than the bytes a pattern holds, compiled and searched with, by what was measured: under 400 for an
 * instruction, with what a search keeps of it; for a pattern with alternatives, what a search builds to look
 * for its words, up to 32 automata, each under 1 KB and 20 for each character of the pattern; under 12 KB for
 * a Unicode class; and what the text of the pattern takes.
 */
const held = (pattern: string, instructions: number) =>
    instructions * 400 +
    (pattern.includes('|') ? 32 * (1024 + 20 * pattern.length) : 0) +
    12_288 * unicodeClasses(pattern) +
    64 * (pattern.length + 64)

/**
 * The share of what is kept that `pattern` takes, by their number or by what they hold, whichever is more,
 * told from its text. Patterns whose shares come to one at the most are all kept at once, with a tenth of
 * each left for Grant's own.
 */
export const keptShare = (pattern: string) =>
    Math.max(1 / (0.9 * 1000), held(pattern, writtenOut(pattern)) / (0.9 * MAX_KEPT))

/** Whether `pattern` is compiled, and would not be compiled again. */
export const isKept = (pattern: string) => kept.has(pattern)

function find(pattern: string, glob = false): Kept {
    // Never compiled, so it costs nothing and says what is wrong with it under any cap.
    if (pattern.length > MAX_PATTERN) {
        const message = `Regex is longer than ${MAX_PATTERN} characters`

        throw new ExpressionError('EXP-130', said('EXP-130.long', { params: { max: MAX_PATTERN }, message }))
    }

    // Before what is kept is looked at, so that a cap answers the same with it or without.
    payFor(pattern, glob)

    const found = kept.get(pattern)

    if (found) {
        // LRU: moved to the end
        kept.delete(pattern)
        kept.set(pattern, found)

        return found
    }

    const refused = refusals.get(pattern)

    if (refused) {
        // LRU: moved to the end
        refusals.delete(pattern)
        refusals.set(pattern, refused)

        // An error of its own, which whoever gets it may add to.
        throw Object.assign(new ExpressionError('EXP-130', refused.message), refused)
    }

    // A copy that is its own text: one cut out of a long text would keep all of that, as long as it is kept.
    const own = JSON.parse(JSON.stringify(pattern)) as string
    let built: ReturnType<typeof compile>

    try {
        built = compile(own)
    } catch (error) {
        remember(own, error as ExpressionError)
        throw error
    }

    const entry = { ...built, bytes: held(own, built.compiled.programSize()) }
    total += entry.bytes

    // The longest unused go first, for their number or for what they hold.
    for (const [old, oldest] of kept) {
        if (kept.size < 1000 && total <= MAX_KEPT) break

        kept.delete(old)
        total -= oldest.bytes
    }

    kept.set(own, entry)

    return entry
}

/** Compiles `pattern` and keeps it, or says why it is not one. `glob` says that a glob is translated to it. */
export function checkPattern(pattern: string, glob = false): void {
    find(pattern, glob)
}

/** The named groups `pattern` defines, as RE2 compiles it (not as its text looks). */
export const groupNames = (pattern: string) => Object.keys(find(pattern).compiled.namedGroups())

// No pattern comes to fewer than 3, but one that matches nothing comes to 2 with or without the group.
const sizeOf = ({ compiled, added }: Kept) => Math.max(compiled.programSize() - GROUP_INSTRUCTIONS * added, 3)

/** The instructions of `pattern` as it is written: what a search is charged by. */
export const programSize = (pattern: string) => sizeOf(find(pattern))

/** What searching `characters` with a program of `size` instructions is charged at. */
export const searchUnits = (size: number, characters: number) => size * (1 + (characters >>> 3))

/** What compiling `pattern` would write out, by its text: nothing of one that is refused before that. */
export function writtenOut(pattern: string): number {
    if (pattern.length > MAX_PATTERN) return 0

    // Worked out once for a pattern that is kept.
    const bound = kept.get(pattern)?.bound ?? programBound(pattern)

    return bound > MAX_PROGRAM ? 0 : bound
}

/**
 * What `read` finds in `value` with `pattern`; `added` is the number of groups that are in front of its own.
 * What a search keeps grows with the program and, many times over, with its groups: with more than one, it
 * is let go of.
 */
export function searched<Result>(
    value: string,
    pattern: string,
    read: (matcher: Matcher, added: number) => Result
): Result {
    const found = find(pattern)
    const { compiled, added } = found
    // Twice what a condition is charged: a program of tens of thousands of instructions takes up to about
    // 200 ns a unit over a long text, where a compile takes under 100.
    payForSearch(2 * searchUnits(sizeOf(found), value.length))

    try {
        return read(compiled.matcher(value), added)
    } finally {
        if (compiled.groupCount() - added > 1) compiled.reset()
    }
}
