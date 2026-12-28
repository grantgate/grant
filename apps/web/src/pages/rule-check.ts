// SPDX-License-Identifier: Apache-2.0
// What the server finds wrong with the condition and the reason of a rule as they are typed. The web does not
// load the compiler of expressions, so the rule tester is asked, with no release to try them on.

import { useEffect, useRef, useState } from 'react'
import { ApiError, type RuleProblem } from '../api.ts'
import { isItemList, isObject, keyOf, member } from '../draft-document.ts'
import { rulesOf } from '../rule-words.ts'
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

export interface RuleCheck {
    /** The last answer, with the texts it is about. */
    answer?: { when: string; reason: string; problems: RuleProblem[] }
    /** Why the last try gave none. */
    unasked?: string
    /** For the server's limit a minute: it is asked again by itself. */
    paused?: boolean
}

const whyNot = (error: unknown) =>
    error instanceof ApiError && error.code === 'config.invalid'
        ? 'Something else in the configuration cannot be read, so the expression and the reason are not checked. Press Check to see what.'
        : `The expression and the reason could not be checked. ${error instanceof Error ? error.message : ''}`

/** One request at a time, and the next with what is typed by then. */
export function useRuleCheck(builder: Builder, key: string, when: string, reason: string) {
    const [check, setCheck] = useState<RuleCheck>({})
    const [round, setRound] = useState(0)
    const latest = useRef({ builder, key, when, reason })
    latest.current = { builder, key, when, reason }
    /** What was last sent, and whether the server could not read it. */
    const sent = useRef<{ when: string; reason: string; document: string; refused: boolean }>(undefined)
    const due = useRef(false)
    const asking = useRef(false)
    const left = useRef(false)
    // Refused for what may be anywhere in the document: asked again once that changes.
    const elsewhere = sent.current?.refused ? JSON.stringify(askable(builder.document)) : ''

    const ask = async () => {
        due.current = true
        if (asking.current) return
        asking.current = true
        let refusals = 0

        while (due.current && !left.current) {
            due.current = false
            const { builder, key, when, reason } = latest.current
            const at = rulesOf(builder.document).findIndex((rule) => keyOf(rule) === key)
            const document = askable(builder.document)
            const now = { when, reason, document: JSON.stringify(document), refused: false }
            sent.current = now

            try {
                const { rules } = await builder.client.testRules(builder.project, document)
                refusals = 0
                setCheck({ answer: { when, reason, problems: rules[at]?.problems ?? [] } })
            } catch (error) {
                const busy = error instanceof ApiError && error.status === 429
                const wait = busy ? (error.retryAfter ?? SHORT_WAIT_S) : 0
                const paused = wait > SHORT_WAIT_S

                if (busy && (paused || refusals < BUSY_TRIES)) {
                    if (paused) setCheck(({ answer }) => ({ answer, unasked: PAUSED, paused }))
                    else refusals++
                    await new Promise((resolve) => setTimeout(resolve, wait * 1000))
                    due.current = true
                } else {
                    now.refused = error instanceof ApiError && error.code === 'config.invalid'
                    setCheck(({ answer }) => ({ answer, unasked: whyNot(error) }))
                }
            }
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
        if (!latest.current.builder.canEdit || (same && !mended)) return
        const timer = setTimeout(() => void ask(), CHECK_AFTER_MS)

        return () => clearTimeout(timer)
    }, [when, reason, elsewhere, round, builder.canEdit])

    const again = () => {
        sent.current = undefined
        setRound((was) => was + 1)
    }

    return { ...check, again }
}
