// SPDX-License-Identifier: Apache-2.0
// What the server says of a rule while it is written: what is wrong with its condition and its reason, and
// what it says of the latest releases. The web does not load the compiler of expressions, so the rule tester
// is asked, one request for a change: without releases while a text is being typed.

import { canonicalJson, LIMITS, slug } from '@grantgate/config-model'
import { useEffect, useMemo, useRef, useState } from 'react'
import { releaseTypesOf } from '../action-facts.ts'
import { ApiError, type RuleProblem } from '../api.ts'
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

/** The kinds of release the rule looks at, of those there are: all of them where it names none. */
function kindsOf(document: unknown, key: string) {
    const rule = rulesOf(document).find((each) => keyOf(each) === key)
    const named = [member(member(rule, 'appliesTo'), 'releaseTypes') ?? []].flat()

    const kinds = releaseTypesOf(document).flatMap(({ id }) =>
        !named.length || named.includes(id) ? [id] : []
    )

    // What the server refuses before it reads the document is left out: the document says what is wrong.
    return kinds.filter((id) => slug.safeParse(id).success).slice(0, LIMITS.releaseTypes)
}

type Answer = { when: string; reason: string; problems: RuleProblem[] }

export interface RuleCheck {
    /** The last answer, with the texts it is about. */
    answer?: Answer
    tried?: Tried
    /** Why the last try gave none. */
    unasked?: string
    /** For the server's limit a minute: it is asked again by itself. */
    paused?: boolean
    /** The document of the releases that are shown, and what was answered with them. */
    good?: { document: string; answer: Answer }
}

const whyNot = (error: unknown) =>
    error instanceof ApiError && error.code === 'config.invalid'
        ? 'Something else in the configuration cannot be read, so the expression and the reason are not checked. Press Check to see what.'
        : `The expression and the reason could not be checked. ${error instanceof Error ? error.message : ''}`

/** One request at a time, and the next with what is typed by then. */
export function useRuleCheck(builder: Builder, key: string, when: string, reason: string, typing: boolean) {
    const [check, setCheck] = useState<RuleCheck>({})
    const [round, setRound] = useState(0)
    const latest = useRef({ builder, key, when, reason, typing })
    latest.current = { builder, key, when, reason, typing }
    // As `same` compares: a choice that was undone leaves its keys in another order.
    const written = useMemo(() => canonicalJson(askable(builder.document)), [builder.document])
    /** The document the releases shown are of, and the one they are being asked about. */
    const tried = useRef<string>(undefined)
    const awaited = useRef<string>(undefined)
    /** What was last sent, and whether the server could not read it. */
    const sent = useRef<{ when: string; reason: string; document: string; refused: boolean }>(undefined)
    const due = useRef(false)
    const asking = useRef(false)
    const left = useRef(false)
    // Refused for what may be anywhere in the document: asked again once that changes.
    const elsewhere = sent.current?.refused ? written : ''

    const ask = async () => {
        due.current = true
        if (asking.current) return
        asking.current = true
        let refusals = 0

        while (due.current && !left.current) {
            due.current = false
            const { builder, key, when, reason, typing } = latest.current
            const at = rulesOf(builder.document).findIndex((rule) => keyOf(rule) === key)
            const document = askable(builder.document)
            const now = { when, reason, document: canonicalJson(document), refused: false }
            sent.current = now
            if (!typing) awaited.current = now.document

            try {
                const kinds = typing ? [] : kindsOf(document, key)
                const said = await builder.client.testRules(builder.project, document, kinds)
                refusals = 0
                if (!typing) tried.current = now.document
                const answer = { when, reason, problems: said.rules[at]?.problems ?? [] }
                // The names on the page are the draft's: the copy that was asked about has some filled in.
                const releases = {
                    releases: said.releases,
                    warnings: said.warnings,
                    document: builder.document
                }
                const good = { document: now.document, answer }
                setCheck((was) =>
                    typing ? { answer, tried: was.tried, good: was.good } : { answer, tried: releases, good }
                )
            } catch (error) {
                const busy = error instanceof ApiError && error.status === 429
                const wait = busy ? (error.retryAfter ?? SHORT_WAIT_S) : 0
                const paused = wait > SHORT_WAIT_S

                if (busy && (paused || refusals < BUSY_TRIES)) {
                    if (paused) setCheck((was) => ({ ...was, unasked: PAUSED, paused }))
                    else refusals++
                    await new Promise((resolve) => setTimeout(resolve, wait * 1000))
                    due.current = true
                } else {
                    now.refused = error instanceof ApiError && error.code === 'config.invalid'
                    // Asking the same again would be refused again.
                    if (now.refused && !typing) tried.current = now.document
                    setCheck(({ answer, tried, good }) => ({ answer, tried, good, unasked: whyNot(error) }))
                }
            }
            awaited.current = undefined
        }
        asking.current = false
    }

    useEffect(() => {
        left.current = false

        return () => {
            left.current = true
        }
    }, [])
    // biome-ignore lint/correctness/useExhaustiveDependencies: asked for a new text, or when asked to
    useEffect(() => {
        const last = sent.current
        const same = last && last.when === when && last.reason === reason
        const mended = last?.refused && last.document !== elsewhere
        // The releases are judged by the whole document, and are not asked about in the middle of a word.
        const moved = !typing && written !== tried.current && written !== awaited.current
        if (!latest.current.builder.canEdit || (same && !mended && !moved)) return
        const timer = setTimeout(() => void ask(), CHECK_AFTER_MS)

        return () => clearTimeout(timer)
    }, [when, reason, elsewhere, round, builder.canEdit, typing, written])

    const again = () => {
        sent.current = tried.current = awaited.current = undefined
        setRound((was) => was + 1)
    }
    const { good, ...said } = check
    // What could not be checked since was something else: what is shown is of what is written now, and so
    // is what was answered with it, whatever a later check of another text said.
    const current = good?.document === written && good.answer.when === when && good.answer.reason === reason
    /** What is shown of the releases is of a document that has changed since. */
    const behind = good !== undefined && good.document !== written

    return {
        ...said,
        ...(current && { answer: good.answer, unasked: undefined, paused: false }),
        behind,
        again
    }
}
