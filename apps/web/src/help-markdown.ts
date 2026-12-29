// SPDX-License-Identifier: Apache-2.0
// The help texts of apps/docs/src/content/help, read at build time into the small tree the drawer draws: no
// HTML is ever made of them. Only what a text needs is read; what Markdown would make something else of
// stops the build, rather than be shown as it is written.

export type Inline = string | { code: string } | { bold: Inline[] } | { to: string; words: Inline[] }
export type Block = { p: Inline[] } | { list: Inline[][]; numbered?: true } | { code: string }

export interface HelpText {
    title: string
    summary: string
    /** Keys of other texts, offered under this one. */
    related: string[]
    body: Block[]
}

export type HelpTexts = Record<string, HelpText>

const KEY = /^[a-zA-Z][a-zA-Z0-9.]*$/
const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)]*)\)/g
/** How a line begins that Markdown would make something of that the drawer does not draw. */
const REFUSED = /^\s*(#|>|\||<|!\[|\[[^\]]*\]:|~~~|[*+](\s|$)|\d+\)\s)/
/** A line of marks alone: under words it makes a heading of them, else it is a rule or part of a table. */
const RULE = /^\s*([-:|\s]*-[-:|\s]*|=+|([*_]\s*){3,})$/
/** Marks left in the words: emphasis, code, links, footnotes, addresses, entities and escapes not read. */
const LEFT =
    /\*|`|~~|(?<![\p{L}\p{M}\p{N}])_|_(?![\p{L}\p{M}\p{N}])|\]\(|\]\[|\[\^|https?:\/\/|&#?\w+;|\\[!-/:-@[-`{-~]/u
const ITEM = /^(?:-|(\d+)\.)\s+(.*)$/
/** A line that ends so is broken there by Markdown, and here would be joined to the next. */
const BROKEN = /( {2}|\\)$/
const NESTED = /^\s+([-*+]|\d+[.)])(\s|$)/

function inline(text: string, refuse: (why: string) => never): Inline[] {
    const parts: Inline[] = []
    let at = 0
    const plain = (words: string) => {
        if (/<[a-zA-Z/!]/.test(words)) refuse(`HTML is not drawn: ${words}`)
        if (LEFT.test(words)) refuse(`this would be shown as it is written: ${words}`)
        if (words) parts.push(words)
    }

    for (const match of text.matchAll(INLINE)) {
        const [whole, code, bold, words, to] = match
        plain(text.slice(at, match.index))
        at = match.index + whole.length

        if (words !== undefined && text[match.index - 1] === '!') refuse(`a picture is not drawn: ${whole}`)
        if (code !== undefined) parts.push({ code })
        else if (bold !== undefined) parts.push({ bold: inline(bold, refuse) })
        else {
            if (!KEY.test(to as string)) refuse(`a link leads to another text by its key, not to ${to}`)
            parts.push({ to: to as string, words: inline(words as string, refuse) })
        }
    }
    plain(text.slice(at))

    return parts
}

function blocks(source: string, refuse: (why: string) => never): Block[] {
    const found: Block[] = []
    const lines = source.split('\n')

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] as string
        if (!line.trim()) continue

        if (line.startsWith('```')) {
            const end = lines.indexOf('```', i + 1)
            if (end < 0) refuse('a block of code is not closed')
            found.push({ code: lines.slice(i + 1, end).join('\n') })
            i = end
            continue
        }
        if (/^\s/.test(line)) refuse(`a block does not begin indented: ${line}`)

        const chunk = [line]
        while (lines[i + 1]?.trim() && !lines[i + 1]?.startsWith('```')) chunk.push(lines[++i] as string)
        for (const [at, each] of chunk.entries()) {
            // At the end of a block two spaces break nothing, and a `\` is shown.
            if (each.endsWith('\\') || (at < chunk.length - 1 && BROKEN.test(each)))
                refuse(`a forced line break is not drawn: ${each}`)
            if (REFUSED.test(each) || RULE.test(each) || each.trim().startsWith('```'))
                refuse(`this is not drawn: ${each}`)
        }

        const first = ITEM.exec(line)
        if (!first) {
            if (chunk.some((each) => ITEM.test(each))) refuse(`a list begins after an empty line: ${line}`)
            found.push({ p: inline(chunk.map((each) => each.trim()).join(' '), refuse) })
            continue
        }

        const numbered = first[1] !== undefined
        const items: string[] = []
        for (const each of chunk) {
            const item = ITEM.exec(each)
            if (item) {
                if ((item[1] !== undefined) !== numbered) refuse(`a list is numbered or it is not: ${each}`)
                if (numbered && Number(item[1]) !== items.length + 1)
                    refuse(`a numbered list counts from 1: ${each}`)
                items.push(item[2] as string)
            } else if (NESTED.test(each)) refuse(`a list holds no list: ${each}`)
            else if (/^\s/.test(each)) items[items.length - 1] += ` ${each.trim()}`
            else refuse(`a line under a list is indented: ${each}`)
        }
        const list = items.map((each) => inline(each, refuse))
        found.push(numbered ? { list, numbered: true } : { list })
    }

    return found
}

/** One text: `title`, `summary` and `related` between two `---`, then what it says. */
export function parseHelp(source: string, file: string): HelpText {
    const refuse = (why: string): never => {
        throw new Error(`Help text ${file}: ${why}`)
    }
    const [, head, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source.replace(/\r\n/g, '\n')) ?? []
    if (head === undefined || body === undefined) refuse('it begins with its title and summary between ---')

    const fields = new Map<string, string>()
    // Biome sets an empty line after the first `---`.
    for (const line of (head as string).split('\n').filter((each) => each.trim())) {
        const [, name, value] = /^(title|summary|related):\s*(.*)$/.exec(line) ?? []
        if (!name || fields.has(name))
            refuse(`a line of its head is title, summary or related, once: ${line}`)
        fields.set(name as string, (value as string).trim())
    }
    const title = fields.get('title')
    const summary = fields.get('summary')
    if (!title || !summary) refuse('it has a title and a summary')
    // Drawn as they are written, so they hold words alone.
    for (const value of [title as string, summary as string]) {
        const read = inline(value, refuse)
        if (read.length !== 1 || typeof read[0] !== 'string' || REFUSED.test(value))
            refuse(`a title and a summary are words alone: ${value}`)
    }

    const listed = fields.get('related') ?? '[]'
    if (!/^\[.*\]$/.test(listed)) refuse('related is a list, such as [environments, environment.protected]')
    const related = listed
        .slice(1, -1)
        .split(',')
        .map((each) => each.trim())
        .filter(Boolean)
    for (const key of related) if (!KEY.test(key)) refuse(`related is a list of keys, not ${key}`)

    return {
        title: title as string,
        summary: summary as string,
        related,
        body: blocks(body as string, refuse)
    }
}
