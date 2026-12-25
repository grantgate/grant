// SPDX-License-Identifier: Apache-2.0
// Hides recognisable credentials in text a workflow reports, before it is stored (.plan/13 §16.2). Only the
// shapes below are caught: Grant, webhook, GitHub and Slack tokens, PEM and PGP private keys (whole or cut
// off at either end), and JSON Web Tokens, signed or encrypted, whose parts are not unusually short. Other
// secrets, such as passwords or cloud keys, are not, and percent-encoded or line-wrapped credentials are not
// decoded. Nor are a token whose fixed prefix was itself cut off, or a JWT whose header JSON starts with
// whitespace and so does not begin with `eyJ`. A link whose host held a credential is stored with an invalid
// URL. This is a safety net: a workflow must still not send secrets.

/** A credential found in the text, as the index range `start` to `end`. */
type Span = [start: number, end: number, type: string]

const PATTERNS: [type: string, pattern: RegExp][] = [
    ['grant-token', /grant_(?:ci|pat|run|setup)_[A-Za-z0-9]{16,}/g],
    // Base64 only, so a name such as whsec_production_signing_key stays. `/` is base64 too, so one right after
    // a key in a URL path is hidden with what follows it.
    ['webhook-key', /whsec_[A-Za-z0-9+/=]{16,}/g],
    // A fine-grained token has `_` inside: the long run before it tells it from a descriptive name.
    ['github-token', /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9]{20,}(?:_[A-Za-z0-9]*)?/g],
    // xoxd values are base64, maybe percent-encoded. Searched apart, as they take characters others do not.
    ['slack-token', /xoxd-[A-Za-z0-9+/=%_-]{10,}/g],
    // An app token names its app, `A…`: names such as nginxapp-1-production do not.
    ['slack-token', /xox[a-z]-[A-Za-z0-9-]{10,}|xapp-\d+-A[A-Z0-9]{8,}[A-Za-z0-9-]*/g]
]

/**
 * A match can begin in the last characters of an earlier one and reach past it, as the second of two tokens
 * pasted together does, so the search goes back this far. That is longer than any prefix, and constant, so
 * the work stays linear.
 */
const RESCAN = 16

function patternSpans(text: string): Span[] {
    const spans: Span[] = []
    for (const [type, pattern] of PATTERNS) {
        for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
            const end = pattern.lastIndex
            spans.push([match.index, end, type])
            pattern.lastIndex = Math.max(match.index + 1, end - RESCAN)
        }
    }
    return spans
}

// PEM and PGP markers: digits name kinds such as ED25519, and BLOCK is PGP's.
const KEY_MARKER = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g

/** A log tail can start or stop inside a key, so a BEGIN or an END marker is enough on its own. */
function keySpans(text: string): Span[] {
    const spans: Span[] = []
    let open = -1
    let closed = 0
    for (let marker = KEY_MARKER.exec(text); marker; marker = KEY_MARKER.exec(text)) {
        const end = KEY_MARKER.lastIndex
        if (marker[1] === 'END') {
            // With no BEGIN the text started inside a key, so everything since the last one goes.
            spans.push([open < 0 ? closed : open, end, 'private-key'])
            open = -1
            closed = end
        } else if (open < 0) {
            open = marker.index
        }
        // The five dashes that close one marker can open the next.
        KEY_MARKER.lastIndex = end - 5
    }
    if (open >= 0) spans.push([open, text.length, 'private-key'])
    return spans
}

// JSON Web Tokens are scanned by segment: one regular expression would start again at every `eyJ` of a long
// run and take quadratic time.
const SEGMENT = /[\w-]+/g
// What follows a header: the four segments of an encrypted token (JWE, whose key segment may be empty), tried
// first so that no part stays behind, or the two of a signed one (JWS). Last, one long segment: a tail cut
// inside the header leaves the payload, which begins with `eyJ` too, and the signature, and with a guessed
// header those make a working token.
const AFTER_HEADER = /\.(?:[\w-]*\.[\w-]{16,}\.[\w-]+\.[\w-]+|[\w-]{16,}\.[\w-]+|[\w-]{32,})/y
/** Shorter than this, `eyJ` is more likely part of a name such as surveyJs.min.js. */
const MIN_HEADER = 16

function jwtSpans(text: string): Span[] {
    const spans: Span[] = []
    for (const segment of text.matchAll(SEGMENT)) {
        const head = segment[0].indexOf('eyJ')
        if (head < 0 || segment[0].length - head < MIN_HEADER) continue

        AFTER_HEADER.lastIndex = segment.index + segment[0].length
        if (AFTER_HEADER.test(text)) spans.push([segment.index + head, AFTER_HEADER.lastIndex, 'jwt'])
    }
    return spans
}

/**
 * `text` with every recognised credential replaced by `[REDACTED:<type>]`, and nothing else changed.
 * Credentials that overlap become one marker, named after the one that starts first, or the longest of those.
 */
export function redactSecrets(text: string): string {
    const spans = [...patternSpans(text), ...keySpans(text), ...jwtSpans(text)].sort(
        (a, b) => a[0] - b[0] || b[1] - a[1]
    )
    let out = ''
    let hidden = 0
    for (const [start, end, type] of spans) {
        if (start >= hidden) out += `${text.slice(hidden, start)}[REDACTED:${type}]`
        hidden = Math.max(hidden, end)
    }
    return out + text.slice(hidden)
}

/**
 * A provider's text as it may be kept: recognisable credentials hidden first, so that a cut leaves no part of
 * one, then nothing a database refuses (NUL, unpaired surrogates), and at most `max` characters.
 */
export function storedText(text: string, max: number): string {
    const safe = redactSecrets(text)
        .replaceAll('\u0000', '\uFFFD')
        .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')

    return Array.from(safe).slice(0, max).join('')
}
