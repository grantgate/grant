// SPDX-License-Identifier: Apache-2.0
// What of a connector's words may be kept or said of a run (13 §8). A provider can answer with what it was
// sent, so each log line, failure and accepted answer is looked through for the run's credentials first.

import {
    type ConnectorContext,
    ConnectorError,
    type DispatchResult,
    type ExternalRef
} from '@grantgate/connector-sdk'
import { type DispatchAccepted, isPlainRefusal, isStorableText } from '@grantgate/core'
import { joined, said } from '@grantgate/words'

/** How far into a value a credential is looked for. What is deeper, a cycle included, counts as quoting one. */
const MAX_DEPTH = 8
/** A text a connector keeps in `ctx.kv` that is shorter than this is taken for a name, not a credential. */
const MIN_KEPT_CREDENTIAL = 16
/** A word that may be base64 or base64url. */
const ENCODED = /[A-Za-z0-9+/_-]{8,}/g

/** Each place `part` starts in `text`. */
function placesOf(text: string, part: string) {
    const places: number[] = []
    for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) places.push(at)
    return places
}

/**
 * Everything a connector must not say back: the run token, the grant_context around it, the secrets it reads
 * and the credentials it keeps in `ctx.kv`, as they are or in base64 (a Basic pair). What it derives some
 * other way (a signature, a token it does not cache) or encodes otherwise is the connector's own to keep out
 * of what it says. A host name its settings give is in most of what is said of it, and a short credential,
 * such as a user name, is often part of one: what stands wholly inside such a name is taken for the name.
 */
export function watch() {
    const held = new Set<string>()
    const hosts = new Set<string>()
    const add = (value: string) => {
        // Also line by line: a key is quoted in parts. A few characters would be found in any sentence.
        for (const part of [value, ...value.split('\n')]) {
            if (part.trim().length >= 4) held.add(part.trim())
        }
    }
    const holds = (text: string) => {
        const named = [...hosts].flatMap((host) => placesOf(text, host).map((at) => [at, at + host.length]))
        // One that runs past the name, however it starts, is not the name.
        const inName = (at: number, end: number) =>
            named.some(([from = 0, to = 0]) => from <= at && end <= to)

        return [...held].some((each) => placesOf(text, each).some((at) => !inName(at, at + each.length)))
    }
    const inText = (text: string) =>
        holds(text) ||
        // Read from each of the four places a group of base64 may start: after `/`, `-` or `_` it is one word
        // with what stands before it.
        (text.match(ENCODED) ?? []).some((word) =>
            [0, 1, 2, 3].some((from) => holds(Buffer.from(word.slice(from), 'base64').toString()))
        )
    const within = (value: unknown, depth: number): boolean => {
        if (typeof value === 'string') return inText(value)
        if (typeof value === 'number') return holds(String(value))
        if (typeof value !== 'object' || value === null) return false
        if (depth >= MAX_DEPTH) return true

        return Object.entries(value).some(([key, item]) => inText(key) || within(item, depth + 1))
    }

    return {
        add,
        /** Take the hosts of the addresses among a connection's settings, which are no secret, for names. */
        own(settings: unknown) {
            for (const value of Object.values(settings ?? {})) {
                if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || !URL.canParse(value))
                    continue
                const { host, hostname } = new URL(value)
                // With its port and without, as a transport names it. A bare word such as `jenkins` is left
                // to the check: it would be excused wherever it stands.
                for (const name of [host, hostname]) if (/[.:]/.test(name)) hosts.add(name)
            }
        },
        /** Whether a value quotes a credential, or cannot be looked through to say that it does not. */
        quoted(value: unknown): boolean {
            try {
                // As it stands, which is how a log reads it, and as it is written: `toJSON` may say more.
                return within(value, 0) || within(written(value), 0)
            } catch {
                // A cycle, a bigint, or a getter or a proxy that throws.
                return true
            }
        }
    }
}

/** A value as it is written to a store or a log. Throws where it cannot be. */
function written(value: unknown): unknown {
    const json = JSON.stringify(value)
    return json === undefined ? undefined : JSON.parse(json)
}

/** Whether every store takes a written value: PostgreSQL's JSONB refuses NUL and unpaired surrogates. */
function storable(value: unknown): boolean {
    if (typeof value === 'string') return isStorableText(value)
    if (typeof value !== 'object' || value === null) return true

    return Object.entries(value).every(([key, item]) => isStorableText(key) && storable(item))
}

export type Watch = ReturnType<typeof watch>

/** Remember each text long enough to be a credential in what a connector keeps. */
function remember(seen: Watch, value: unknown, depth = 0) {
    if (typeof value === 'string') {
        if (value.length >= MIN_KEPT_CREDENTIAL) seen.add(value)
    } else if (typeof value === 'object' && value !== null && depth < MAX_DEPTH) {
        for (const item of Object.values(value)) remember(seen, item, depth + 1)
    }
}

/**
 * The connector's context for one piece of work, such as a run: what it reads is remembered, and its log lines
 * say what they are of.
 */
export function watched(ctx: ConnectorContext, seen: Watch, of: { runId?: string }): ConnectorContext {
    const line = (level: keyof ConnectorContext['log']) => (message: string, fields?: object) => {
        try {
            if (seen.quoted([message, fields]))
                ctx.log[level]('A connector log line is withheld: it may quote a credential.', of)
            else ctx.log[level](message, { ...fields, ...of })
        } catch {
            // The log itself failed. A line never costs the connector the call it is making.
        }
    }
    const kept = <T>(value: T) => {
        remember(seen, value)
        return value
    }
    seen.own(ctx.connection.config)

    return {
        ...ctx,
        log: { debug: line('debug'), info: line('info'), warn: line('warn'), error: line('error') },
        secrets: {
            async get(name) {
                const value = await ctx.secrets.get(name)
                seen.add(value)
                return value
            },
            async getOptional(name) {
                const value = await ctx.secrets.getOptional(name)
                if (value !== undefined) seen.add(value)
                return value
            }
        },
        kv: {
            get: async <T>(key: string) => kept(await ctx.kv.get<T>(key)),
            set: (key, value, ttlSeconds) => ctx.kv.set(key, kept(value), ttlSeconds),
            delete: (key) => ctx.kv.delete(key)
        }
    }
}

const WITHHELD = 'The provider call failed, and what was said of it is withheld: it quoted a credential.'
const WITHHELD_HINT =
    'Check at the provider whether anything started, and check the connection’s settings, before you request the run again.'

/** The id of what Grant says in the connector's place: of its message, its advice, or both. */
function withheldWords(message: boolean, hint: boolean) {
    if (message && hint) return said('failure.withheld', { message: WITHHELD, hint: WITHHELD_HINT }).words
    if (message) return said('failure.withheld_message', { message: WITHHELD }).words

    return hint ? said('failure.withheld_hint', { hint: WITHHELD_HINT }).words : undefined
}

/** What a failed call is recorded as. */
export function failureOf(error: unknown, signal: AbortSignal, seen: Watch) {
    // Nothing is read from anything else: dispatchRun takes it for possibly sent.
    if (!(error instanceof ConnectorError)) return new Error('The executor failed unexpectedly.')

    const { retryable, providerStatus, retryAfterMs, hint } = error.options
    // `yes` is a refusal only with a status to show for it that says no and nothing else. Without one the
    // answer was cut off, timed out, too large or aborted after the request left, and under any other status
    // the provider may have taken the request on.
    const sentToProvider =
        error.options.sentToProvider === 'yes' && !isPlainRefusal(providerStatus)
            ? 'unknown'
            : error.options.sentToProvider
    // Stopping Grant is no fault of the run: what certainly never left may go later.
    const again = retryable || (signal.aborted && sentToProvider === 'no')
    const [code, message, advice] = [error.code, error.message, hint].map((each) => seen.quoted(each))
    // A parameter is part of the sentence it names, but a connector is not trusted to have kept to that.
    if (error.options.words && seen.quoted(error.options.words)) delete error.options.words

    if (code || message || advice) {
        const own = advice || hint === undefined

        const [told, advised] = [message ? WITHHELD : error.message, own ? WITHHELD_HINT : hint]
        const theirs = error.options.words
        const ours = withheldWords(Boolean(message), Boolean(own))
        // What stays of the connector's keeps its name, beside Grant's for what is withheld.
        const words =
            !theirs || (message && own)
                ? ours
                : joined(
                      [{ message: told, words: message ? ours : theirs }],
                      [{ hint: advised, words: own ? ours : theirs }]
                  ).words

        return new ConnectorError(code ? 'unknown' : error.code, told, {
            sentToProvider,
            retryable: again,
            hint: advised,
            // Grant's own hint here says to look first; the connector's says so where it did.
            ...((own || error.options.hintLooksFirst) && { hintLooksFirst: true }),
            ...(providerStatus !== undefined && { providerStatus }),
            ...(retryAfterMs !== undefined && { retryAfterMs }),
            ...(words && { words })
        })
    }

    return again === retryable && sentToProvider === error.options.sentToProvider
        ? error
        : error.amended({ sentToProvider, retryable: again })
}

/**
 * A card's failure without what quotes a credential. Whether it may be tried again, and when, stays, and so
 * does what else says whether the message may be there.
 */
export function cardFailure(error: unknown, seen: Watch) {
    // Nothing is read from anything else.
    if (!(error instanceof ConnectorError)) return error

    const { providerMessage, ...options } = error.options
    const told = seen.quoted([error.code, error.message, options.hint, options.words])

    if (!told && (providerMessage === undefined || !seen.quoted(providerMessage))) return error
    if (!told) return new ConnectorError(error.code, error.message, options, error.cause)

    const { hint: _, hintLooksFirst: __, words: ___, ...judged } = options

    return new ConnectorError(seen.quoted(error.code) ? 'unknown' : error.code, WITHHELD, {
        ...judged,
        words: said('failure.withheld_message', { message: WITHHELD }).words
    })
}

/** Cuts what a provider answered down to what may be stored, noting the name of what it leaves out. */
function sift(seen: Watch) {
    const withheld = new Set<string>()
    /** A part of the answer as it will be stored. Undefined, and `name` noted, where it may not be. */
    const keep = (name: string, value: unknown): unknown => {
        if (value === undefined) return undefined
        if (!seen.quoted(value)) {
            const stored = written(value)
            if (storable(stored)) return stored
        }
        withheld.add(name)
        return undefined
    }
    /** The entries that can be kept. A list keeps those of its items that can, each whole. */
    const entries = (name: string, record: object) => {
        try {
            return Object.fromEntries(
                Object.entries(record).flatMap(([key, value]) => {
                    if (keep(name, key) === undefined) return []
                    const kept = Array.isArray(value)
                        ? value.map((item) => keep(name, item)).filter((item) => item !== undefined)
                        : keep(name, value)
                    return kept === undefined ? [] : [[key, kept]]
                })
            )
        } catch {
            // It cannot be read, so none of it is kept.
            withheld.add(name)
            return {}
        }
    }
    /** The provider's reference to a run, with no `id` where the provider's may not be kept. */
    const reference = ({ id, url, data }: ExternalRef, runId: string) => {
        // The run's own id is no credential, even where a short secret is found in it.
        const keptId = id === runId ? runId : (keep('externalRef.id', id) as string | undefined)
        const keptUrl = url ? (keep('externalRef.url', url) as string | undefined) : undefined

        return {
            id: keptId,
            ...(keptUrl !== undefined && { url: keptUrl }),
            ...(data && { data: entries('externalRef.data', data) as Record<string, string | number> })
        }
    }

    return { withheld, entries, reference }
}

/**
 * What an accepted call leaves on the run, without what quotes a credential or cannot be stored, and the
 * names of what was left out. Leaving something out never makes the call less accepted: a connector that
 * named the provider's run still has a reference recorded, with this run's id where the provider's cannot be
 * kept.
 */
export function acceptedOf(
    { externalRef, state, completed, needsCorrelation }: DispatchResult,
    runId: string,
    seen: Watch
): { accepted: DispatchAccepted; withheld: string[] } {
    const { withheld, entries, reference } = sift(seen)
    const ref = externalRef && reference(externalRef, runId)
    const accepted: DispatchAccepted = {
        ...(completed && { completed }),
        ...(needsCorrelation && { needsCorrelation }),
        ...(ref && { externalRef: { ...ref, id: ref.id || runId } }),
        ...(state && { state: entries('state', state) })
    }

    return { accepted, withheld: [...withheld] }
}

/**
 * The reference to a run that a lookup found, as it may be stored, and the names of what was left out. No
 * reference where the id may not be kept: there is nothing then to know the provider's run by.
 */
export function foundRefOf(found: ExternalRef, runId: string, seen: Watch) {
    const { withheld, reference } = sift(seen)
    const { id, ...rest } = reference(found, runId)

    return { ref: id ? { id, ...rest } : undefined, withheld: [...withheld] }
}
