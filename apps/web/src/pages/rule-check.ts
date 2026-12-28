// SPDX-License-Identifier: Apache-2.0
// What the server says of a rule while it is written: what is wrong with its condition and its reason, and
// what it says of the latest releases. The web does not load the compiler of expressions, so the rule tester
// is asked, one request for a change: without releases while a text is being typed.

import { canonicalJson, LIMITS, slug } from '@grantgate/config-model'
import { useEffect, useMemo, useRef, useState } from 'react'
import { releaseTypesOf } from '../action-facts.ts'
import { ApiError, type RuleProblem, type TriedTag } from '../api.ts'
import { isItemList, isObject, keyOf, member } from '../draft-document.ts'
import { rulesOf } from '../rule-words.ts'
import type { Tried } from '../tried.ts'
import type { Builder } from './configure.tsx'

/** How long after the last change the server is asked. */
export const CHECK_AFTER_MS = 800
/** The wait the server asks for while another test runs. A longer one is its limit a minute, and is said. */
const SHORT_WAIT_S = 5
/** How often a busy server is asked again, without a word, before that is said. */
const BUSY_TRIES = 3
const PAUSED = 'Checking is paused: the server takes only so many tests a minute. It goes on by itself.'
const PAUSED_UNSAID: Unsaid = { kind: 'paused' }

const lacks = (text: unknown) => text === undefined || (typeof text === 'string' && !text.trim())

/**
 * The draft as the tester can read it. It reads a whole configuration or none of it, so what a rule still
 * lacks is filled in, on a copy that is only asked about: this checks a rule before it is finished.
 */
export function askable(document: unknown) {
    const rules = member(document, 'rules')
    if (!isItemList(rules)) return document

    return {
        ...(document as object),
        rules: rules.map((rule) => {
            const then = member(rule, 'then') ?? {}
            const does =
                isObject(then) && Object.values(then).some((each) => [each].flat().some((id) => Boolean(id)))

            return {
                ...rule,
                ...(lacks(rule.name) && { name: '-' }),
                ...(rule.when === undefined && { when: 'true' }),
                ...(lacks(rule.reason) && { reason: '-' }),
                // biome-ignore lint/suspicious/noThenProperty: a rule of a configuration has a `then`
                ...(isObject(then) && !does && { then: { ...then, warn: ['unfinished'] } })
            }
        })
    }
}

/** The release types a test may name: those with ids the server takes, within its limit. */
export function kindChoices(document: unknown) {
    return releaseTypesOf(document)
        .filter(({ id }) => slug.safeParse(id).success)
        .slice(0, LIMITS.releaseTypes)
}

/** The kinds of release the rule looks at, of those there are: all of them where it names none. */
function kindsOf(document: unknown, key: string) {
    const rule = rulesOf(document).find((each) => keyOf(each) === key)
    const named = [member(member(rule, 'appliesTo'), 'releaseTypes') ?? []].flat()

    return kindChoices(document).flatMap(({ id }) => (!named.length || named.includes(id) ? [id] : []))
}

/** The kinds of release any rule looks at, of those there are: all of them where one names none. */
function kindsForAll(document: unknown) {
    const rules = rulesOf(document)
    const namedOf = (rule: unknown) => [member(member(rule, 'appliesTo'), 'releaseTypes') ?? []].flat()
    const named = rules.flatMap(namedOf)
    const every = rules.length === 0 || rules.some((rule) => !namedOf(rule).length)

    return kindChoices(document).flatMap(({ id }) => (every || named.includes(id) ? [id] : []))
}

/** What a request asks: the document and typed tag to try, the text it judges, and whether only text. */
export interface Asked {
    /** The whole document with this rule's texts. */
    document: string
    /** The document without the texts of this rule: what the problems apart from the text depend on. */
    rest: string
    /** The typed tag, as JSON, or null where none was sent. */
    sample: string | null
    when: string
    reason: string
    /** Only the problems were asked for: no releases were tried. */
    typing: boolean
}

export interface Answer {
    when: string
    reason: string
    problems: RuleProblem[]
}

export interface Answered {
    asked: Asked
    answer: Answer
}

export interface TriedAnswer {
    asked: Asked
    tried: Tried
}

/** Why a request gave no answer, as data the page writes in its own words. */
export type Unsaid =
    | { kind: 'paused' }
    | { kind: 'rulesFailed'; detail?: string | undefined }
    | { kind: 'checkFailed'; detail?: string | undefined }
    | { kind: 'configUnreadable'; detail?: string | undefined }
    | { kind: 'configOther'; detail?: string | undefined }

export interface RequestRecord {
    asked: Asked
    outcome: { kind: 'answer' } | { kind: 'failure'; message: string; refused: boolean; unsaid?: Unsaid }
}

/** One record for the last request, the last answer, the one being asked and the pause's end. */
export interface CheckState {
    request?: RequestRecord | undefined
    answer?: Answered | undefined
    tried?: TriedAnswer | undefined
    asking?: Asked | undefined
    pausedUntil?: number | undefined
}

export interface CheckView {
    /** The problems of the last answer, where it judged the text written now. */
    answer?: Answer | undefined
    /** The last releases tried, with the document they were tried for. */
    tried?: Tried | undefined
    /** Why the last request gave no answer, until another request or an answer replaces it. */
    unasked?: string | undefined
    /** The same reason as data, so the page writes it in the language shown now. */
    unsaid?: Unsaid | undefined
    /** For the server's limit a minute: it is asked again when the pause ends. */
    paused: boolean
    /** What is shown of the releases is of a document or tag that has changed since. */
    behind: boolean
    /** A try for the current document and tag is due or on its way. */
    waiting: boolean
    /** The last answer is of the text, document and tag written now. */
    settled: boolean
    /** The last request carrying the current tag answered for the current document. */
    tagCurrent: boolean
}

const sameAsked = (a: Asked, b: Asked) => a.document === b.document && a.sample === b.sample
const sameRequest = (a: Asked, b: Asked) =>
    sameAsked(a, b) && a.typing === b.typing && a.when === b.when && a.reason === b.reason

/** A request covers what is written now: a typing one its rest and texts, a full one its document and tag. */
const covers = (asked: Asked, now: Asked) =>
    asked.typing === now.typing &&
    (asked.typing
        ? asked.rest === now.rest && asked.when === now.when && asked.reason === now.reason
        : sameAsked(asked, now))

/** What the page shows of the check, from its state and what is written now. */
export function shownOf(
    state: CheckState,
    now: Asked,
    { canEdit, typing, at }: { canEdit: boolean; typing: boolean; at: number }
): CheckView {
    const request = state.request
    const paused = state.pausedUntil !== undefined && state.pausedUntil > at
    const triedNow = state.tried !== undefined && sameAsked(state.tried.asked, now)
    const answer = state.answer
    const answerFresh =
        answer !== undefined &&
        answer.asked.rest === now.rest &&
        answer.answer.when === now.when &&
        answer.answer.reason === now.reason
    const failedRequest = request !== undefined && request.outcome.kind === 'failure' ? request : undefined
    const failureExact = failedRequest !== undefined && covers(failedRequest.asked, now)
    // A failure of another text is not said over the answer this text already has.
    const failedOutcome =
        failedRequest && (paused || failureExact || !answerFresh) ? failedRequest.outcome : undefined
    const failed = failedOutcome?.kind === 'failure' ? failedOutcome.message : undefined
    const unsaid = failedOutcome?.kind === 'failure' ? failedOutcome.unsaid : undefined
    const tried = state.tried?.tried
    const behind = state.tried !== undefined && !triedNow
    const challenged =
        (state.asking !== undefined &&
            state.asking.sample === now.sample &&
            state.asking.document === now.document) ||
        (failedRequest !== undefined &&
            failedRequest.asked.sample === now.sample &&
            failedRequest.asked.document === now.document)
    const tagCurrent = state.tried !== undefined && sameAsked(state.tried.asked, now) && !challenged
    const asking = state.asking !== undefined
    const pauseOver = state.pausedUntil !== undefined && state.pausedUntil <= at
    const fresh = typing ? answerFresh : answerFresh && triedNow
    const waiting = canEdit && !typing && !paused && (asking || (!fresh && !(failureExact && !pauseOver)))
    // Its problems of an earlier rest stay while that rest is being asked again, and go when it fails.
    const shown = answer !== undefined && (answer.asked.rest === now.rest || !failed)
    const seen =
        answer && shown
            ? answer.answer.problems.filter((problem) => {
                  const field: unknown = problem.pointer[2]
                  if (field !== 'when' && field !== 'reason') return false

                  return answer.answer[field] === now[field]
              })
            : []
    const answerView = answer && seen.length ? { ...answer.answer, problems: seen } : undefined

    return {
        ...(answerView && { answer: answerView }),
        ...(tried && { tried }),
        ...(failed && { unasked: failed }),
        ...(unsaid && { unsaid }),
        paused,
        behind,
        waiting,
        settled: fresh,
        tagCurrent
    }
}

/** Why a typed tag is no release, in the words of this page where the server's are for its API. */
const REFUSALS: Record<string, string> = {
    'release.ambiguous_type': 'This tag fits more than one kind of release. Choose one of them.',
    'release.missing_fields':
        'Releases of this kind have fields that must be filled in, which cannot be done here. Announce the release with its fields first: it will then be in this table.'
}

/** The server's refusals of a sample itself, named here as the server names them. */
const SAMPLE_REFUSALS: ReadonlySet<string> = new Set([
    'release.invalid_tag',
    'release.invalid_commit',
    'release.unknown_type',
    'release.no_matching_type',
    'release.ambiguous_type',
    'release.version_unreadable',
    'release.invalid_pattern',
    'release.invalid_fields',
    'release.missing_fields'
])

/** A sample alone needs the patterns of every type read; without one they are not compiled. */
const isSampleRefusal = (error: unknown): error is ApiError => {
    if (!(error instanceof ApiError) || error.status !== 422) return false
    if (SAMPLE_REFUSALS.has(error.code)) return true

    const errors = member(error.body, 'errors')

    return (
        error.code === 'config.invalid' &&
        Array.isArray(errors) &&
        errors.some((each) => isObject(each) && each.code === 'CFG-409')
    )
}

const whyNot = (error: unknown, all = false): { message: string; unsaid: Unsaid } => {
    if (!(error instanceof ApiError) || error.code !== 'config.invalid') {
        const detail = error instanceof Error ? error.message : ''
        const kind = all ? 'rulesFailed' : 'checkFailed'

        return {
            message: all
                ? `The rules could not be tried. ${detail}`
                : `The expression and the reason could not be checked. ${detail}`,
            unsaid: { kind, detail }
        }
    }
    const errors = member(error.body, 'errors')
    const first = Array.isArray(errors)
        ? errors.find((each) => isObject(each) && typeof each.message === 'string')
        : undefined
    const said = isObject(first) && typeof first.message === 'string' ? ` ${first.message}` : ''
    return {
        message: `${
            all
                ? 'The configuration cannot be read.'
                : 'Something else in the configuration cannot be read, so the expression and the reason are not checked.'
        }${said} Correct the errors under Configuration, then press Check again.`,
        unsaid: { kind: all ? 'configUnreadable' : 'configOther', detail: said.trim() || undefined }
    }
}

/** The document with a rule's texts left out: what its problems depend on apart from those texts. */
const withoutTexts = (document: unknown, key: string | undefined) => {
    const rules = member(document, 'rules')
    if (key === undefined || !isItemList(rules)) return document

    return {
        ...(document as object),
        rules: rules.map((rule) => (keyOf(rule) === key ? { ...rule, when: '', reason: '' } : rule))
    }
}

const askOf = (now: {
    builder: Builder
    key: string | undefined
    when: string
    reason: string
    typing: boolean
    sample: TriedTag | undefined
}): Asked => {
    const document = askable(now.builder.document)

    return {
        document: canonicalJson(document),
        rest: canonicalJson(withoutTexts(document, now.key)),
        sample: now.typing ? null : JSON.stringify(now.sample ?? null),
        when: now.when,
        reason: now.reason,
        typing: now.typing
    }
}

/** One request at a time, and the next with what is typed by then. Without a key, it tries every rule at once. */
export function useRuleCheck(
    builder: Builder,
    key: string | undefined,
    when: string,
    reason: string,
    typing: boolean,
    sample?: TriedTag,
    enabled = true
) {
    const [check, setCheck] = useState<CheckState>({})
    const state = useRef<CheckState>({})
    const latest = useRef({ builder, key, when, reason, typing, sample, enabled })
    latest.current = { builder, key, when, reason, typing, sample, enabled }
    const pauseUntil = useRef(0)
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
    const due = useRef(false)
    const asking = useRef(false)
    const left = useRef(false)
    const written = useMemo(() => canonicalJson(askable(builder.document)), [builder.document])
    const tag = JSON.stringify(sample ?? null)

    const put = (next: CheckState) => {
        state.current = next
        setCheck(next)
    }
    const patch = (change: Partial<CheckState>) => put({ ...state.current, ...change })

    /** Nobody is there to read an answer, or nothing may be asked. */
    const stopped = () => left.current || !latest.current.builder.canEdit || !latest.current.enabled

    const ask = async () => {
        if (stopped() || pauseUntil.current > Date.now()) return
        due.current = true
        if (asking.current) return
        asking.current = true
        let refusals = 0

        try {
            while (due.current && !left.current) {
                due.current = false
                if (pauseUntil.current > Date.now()) break
                clearTimeout(timer.current)
                timer.current = undefined
                const now = latest.current
                if (!now.enabled || !now.builder.canEdit) {
                    patch({ asking: undefined })
                    break
                }
                const asked = askOf(now)
                pauseUntil.current = 0
                patch({ asking: asked, pausedUntil: undefined })
                const at =
                    key === undefined
                        ? -1
                        : rulesOf(now.builder.document).findIndex((rule) => keyOf(rule) === key)
                const document = askable(now.builder.document)
                const sentSample = now.typing ? undefined : now.sample

                try {
                    const kinds = now.typing
                        ? []
                        : key === undefined
                          ? kindsForAll(document)
                          : kindsOf(document, key)
                    let refused: string | undefined
                    const said = await now.builder.client
                        .testRules(now.builder.project, document, kinds, sentSample)
                        .catch((error: unknown) => {
                            // A tag that is no release takes the whole answer with it: the rest is asked without.
                            if (stopped() || now.typing || !sentSample || !isSampleRefusal(error)) {
                                throw error
                            }
                            refused = REFUSALS[error.code] ?? error.message

                            return now.builder.client.testRules(now.builder.project, document, kinds)
                        })
                    if (left.current) return
                    refusals = 0
                    const answer = {
                        when: asked.when,
                        reason: asked.reason,
                        problems: said.rules[at]?.problems ?? []
                    }
                    const tried = {
                        releases: said.releases,
                        warnings: said.warnings,
                        document: now.builder.document,
                        sample: sentSample,
                        refused
                    }
                    put({
                        ...state.current,
                        asking: undefined,
                        pausedUntil: undefined,
                        request: { asked, outcome: { kind: 'answer' } },
                        answer: { asked, answer },
                        ...(now.typing ? {} : { tried: { asked, tried } })
                    })
                } catch (error) {
                    if (left.current) return
                    const busy = error instanceof ApiError && error.status === 429
                    const wait = busy ? (error.retryAfter ?? SHORT_WAIT_S) : 0
                    const paused = wait > SHORT_WAIT_S

                    if (busy && (paused || refusals < BUSY_TRIES)) {
                        if (paused) {
                            const until = Date.now() + wait * 1000
                            pauseUntil.current = until
                            put({
                                ...state.current,
                                asking: undefined,
                                pausedUntil: until,
                                request: {
                                    asked,
                                    outcome: {
                                        kind: 'failure',
                                        message: PAUSED,
                                        refused: false,
                                        unsaid: PAUSED_UNSAID
                                    }
                                }
                            })
                            break
                        }
                        refusals++
                        await new Promise((resolve) => setTimeout(resolve, wait * 1000))
                        if (left.current) return
                        due.current = true
                    } else {
                        const refused = error instanceof ApiError && error.code === 'config.invalid'
                        const why = whyNot(error, key === undefined)
                        put({
                            ...state.current,
                            asking: undefined,
                            request: {
                                asked,
                                outcome: {
                                    kind: 'failure',
                                    message: why.message,
                                    unsaid: why.unsaid,
                                    refused
                                }
                            }
                        })
                    }
                }

                // What was asked stopped being what is wanted while it was on its way: ask for that now.
                const after = latest.current
                if (after.builder.canEdit && after.enabled) {
                    const wanted = askOf(after)
                    if (!sameRequest(wanted, asked)) due.current = true
                }
            }
        } finally {
            asking.current = false
        }
    }
    const askRef = useRef(ask)
    askRef.current = ask

    useEffect(() => {
        left.current = false

        return () => {
            left.current = true
            clearTimeout(timer.current)
        }
    }, [])

    // Once a pause ends, what is written then is asked for once.
    useEffect(() => {
        const until = check.pausedUntil
        if (until === undefined) return
        const wait = until - Date.now()
        const fire = () => {
            pauseUntil.current = 0
            void askRef.current()
        }
        if (wait <= 0) {
            fire()
            return
        }
        const pauseTimer = setTimeout(fire, wait)

        return () => clearTimeout(pauseTimer)
    }, [check.pausedUntil])

    // A change asks after a pause in typing; the timer clears as soon as a request starts.
    // biome-ignore lint/correctness/useExhaustiveDependencies: asked for a new text, or when asked to
    useEffect(() => {
        if (!enabled || pauseUntil.current > Date.now()) return
        const now = latest.current
        if (!now.builder.canEdit) return
        if (state.current.asking) return
        const wanted = askOf(now)
        const held = state.current
        const failureExact = held.request?.outcome.kind === 'failure' && covers(held.request.asked, wanted)
        if (failureExact) return
        const answerFresh =
            held.answer !== undefined &&
            held.answer.asked.rest === wanted.rest &&
            held.answer.answer.when === wanted.when &&
            held.answer.answer.reason === wanted.reason
        const releasesFresh = held.tried !== undefined && sameAsked(held.tried.asked, wanted)
        if (now.typing ? answerFresh : answerFresh && releasesFresh) return
        const start = setTimeout(() => {
            timer.current = undefined
            void askRef.current()
        }, CHECK_AFTER_MS)
        timer.current = start

        return () => clearTimeout(start)
    }, [when, reason, builder.canEdit, typing, written, tag, enabled])

    const again = () => {
        if (asking.current || stopped() || pauseUntil.current > Date.now()) return
        void askRef.current()
    }

    const view = shownOf(check, askOf({ ...latest.current, typing: false }), {
        canEdit: builder.canEdit && enabled,
        typing,
        at: Date.now()
    })

    return { ...view, again }
}
