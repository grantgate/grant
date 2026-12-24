// SPDX-License-Identifier: Apache-2.0
// A template as written (.plan/07 §11), for a connector's check of settings nothing has rendered yet: a
// connector may not import the renderer. Read in one pass by the rules of the renderer's parser.

/** An interpolation: all a check needs of it is whether it reads a secret. */
export interface Interpolation {
    secret: boolean
}

/** Where the `}}` that ends an interpolation is: not one inside a quoted filter argument. -1 if none. */
function closeOf(source: string, from: number): number {
    let quote = ''

    for (let at = from; at < source.length; at++) {
        const char = source[at]

        if (quote) {
            if (char === '\\' && source[at + 1] === quote) at++
            else if (char === quote) quote = ''
        } else if (char === '"' || char === "'") {
            quote = char
        } else if (source.startsWith('}}', at)) {
            return at
        }
    }

    return -1
}

/**
 * The text of a template with each interpolation between: text first and last, empty or not, so that one
 * without any is a single piece. `\{{` is text, and so is what follows an unclosed `{{`, which the
 * renderer's parser refuses.
 */
export function templatePieces(value: string): (string | Interpolation)[] {
    const pieces: (string | Interpolation)[] = []
    let from = 0
    let text = ''

    for (let open = value.indexOf('{{'); open !== -1; open = value.indexOf('{{', from)) {
        if (open > from && value[open - 1] === '\\') {
            text += `${value.slice(from, open - 1)}{{`
            from = open + 2
            continue
        }

        const close = closeOf(value, open + 2)

        if (close === -1) break

        const secret = /^[ \t]*secrets(?![\w-])/.test(value.slice(open + 2, close))

        pieces.push(text + value.slice(from, open), { secret })
        text = ''
        from = close + 2
    }

    pieces.push(text + value.slice(from))

    return pieces
}

/**
 * The text around the interpolations of a template, adjacent ones counted as one: what stays of it whatever a
 * run fills in, one piece when it has none. Undefined when one reads a secret, for a setting that may hold
 * none.
 */
export function textAround(value: string): string[] | undefined {
    const pieces = templatePieces(value)

    if (pieces.some((piece) => typeof piece !== 'string' && piece.secret)) return undefined

    const text = pieces.filter((piece) => typeof piece === 'string')

    // Two with nothing between them can give no more than one can, and no less.
    return text.filter((piece, at) => piece !== '' || at === 0 || at === text.length - 1)
}
