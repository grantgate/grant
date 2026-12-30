// SPDX-License-Identifier: Apache-2.0
// Server-side validation of form values before admission. Only supported, visible input fields may be stored.

import { type Action, parseDuration, RUNNABLE_INPUT_TYPES, rfc3339 } from '@grantgate/config-model'
import {
    compilingWithin,
    ExpressionError,
    evaluateCondition,
    keptShare,
    newPatternCap,
    OverCap,
    parseTimestamp,
    re2FullMatch,
    type WorkBudget
} from '@grantgate/expression'
import { said, type Words } from '@grantgate/words'
import { TOO_MUCH_TOGETHER, tooLargeSaid, tooLargeToRead } from './action-rules.ts'
import { newWorkBudget } from './work-budget.ts'

type Input = Action['inputs'][number]
export type RunInputValue = string | number | boolean | string[] | null
export interface RunInputIssue {
    pointer: string
    code: string
    message: string
    words?: Words
}

type InputResult =
    | { ok: true; inputs: Record<string, RunInputValue> }
    /** `untold`: every issue is an input of which it cannot be told whether it is shown. */
    | { ok: false; issues: RunInputIssue[]; untold?: true }

const supported = new Set<string>(RUNNABLE_INPUT_TYPES)
export const inputTypeSupported = (type: Input['type']) => supported.has(type)
/** Whether an answer to an input of this type is a choice among the options it lists. */
export const takesOptions = (type: Input['type']) => type === 'select' || type === 'multiselect'
/** A field of any other kind is refused even when empty: an action that shows one cannot be run yet. */
export const inputSupported = (input: Input) => inputTypeSupported(input.type) && !input.options?.remote
const storable = (value: string) => !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value)
const stepBase = (input: Input) => input.validation.min ?? 0
const integerInput = (input: Input) =>
    Number.isInteger(input.validation.step ?? 1) && Number.isInteger(stepBase(input))

/** Express the JSON number as a decimal coefficient and a power of ten, including scientific notation. */
function decimal(value: number): [bigint, number] {
    const [significand = '', exponent = '0'] = value.toString().split('e')
    const [whole, fraction = ''] = significand.split('.')
    return [BigInt(`${whole}${fraction}`), Number(exponent) - fraction.length]
}

function onStep(value: number, base: number, step: number): boolean {
    const [v, ve] = decimal(value)
    const [b, be] = decimal(base)
    const [s, se] = decimal(step)
    const exponent = Math.min(ve, be, se)
    const scaled = (coefficient: bigint, power: number) => coefficient * 10n ** BigInt(power - exponent)
    return (scaled(v, ve) - scaled(b, be)) % scaled(s, se) === 0n
}

const UNSEARCHED = said('input.unsearched', {
    message:
        'The conditions and input patterns of this configuration together take too much for this release, so this value was not checked. Enter a shorter one, or ask a project builder to simplify them.'
})
const UNTOLD = 'So whether this input is shown cannot be told.'
const UNJUDGED = said('input.unjudged', {
    message: `${TOO_MUCH_TOGETHER} ${UNTOLD} Ask a project builder to simplify them.`
})
const UNREADABLE_TIME = said('input.timestamp', {
    message: 'Send an RFC 3339 timestamp with seconds and a time zone, such as 2026-12-31T09:30:00+07:00.'
})

function unread(path: string) {
    const tooLarge = tooLargeToRead(path)

    return said(tooLarge.advice ? 'input.too_large_release' : 'input.too_large_given', {
        params: { field: tooLarge.field },
        message: tooLargeSaid(tooLarge, UNTOLD)
    })
}

/** What is wrong with a value, in Grant's words and by their id. */
type Wrong = { message: string; words: Words }

/** What compiling a pattern takes, without the share of its units that a check of a config asks at least. */
const compilingPattern = newPatternCap(0).price

/**
 * Whether `pattern` takes the whole of `value`, paid for out of `work`: the compile, once for the unit of work
 * as a condition's is, and twice the search. Nothing where there is no room for it, which spends the budget.
 */
function searched(value: string, pattern: string, work: WorkBudget): boolean | undefined {
    // Past what can all stay compiled, a pattern may have to be compiled again.
    const paid = work.compiled.has(pattern) && work.share <= 1
    const cap = { ...newPatternCap(work.left), price: paid ? () => 0 : compilingPattern }

    try {
        return compilingWithin(cap, () => re2FullMatch(value, pattern))
    } catch (error) {
        if (!(error instanceof OverCap)) throw error

        return undefined
    } finally {
        work.left = cap.refused > 0 ? -1 : cap.left

        if (cap.paid.has(pattern) && !work.compiled.has(pattern)) {
            work.compiled.add(pattern)
            work.share += keptShare(pattern)
        }
    }
}

/**
 * `now` is when the run is asked for; without it, what counts from that moment is not judged. The search of a
 * value by its pattern comes out of `work`, where there is one.
 */
function checkValue(input: Input, value: unknown, now?: Date, work?: WorkBudget): Wrong | undefined {
    const v = input.validation
    switch (input.type) {
        case 'text':
        case 'textarea': {
            if (typeof value !== 'string' || !storable(value))
                return said('input.text', { message: 'Enter valid text.' })
            const length = [...value].length
            const max = v.maxLength ?? (input.type === 'text' ? 1000 : 10_000)
            if (length < (v.minLength ?? 0) || length > max) {
                const min = v.minLength ?? 0

                return said('input.length', {
                    params: { min, max },
                    message: `Enter between ${min} and ${max} characters.`
                })
            }
            if (v.pattern) {
                try {
                    const matches = work ? searched(value, v.pattern, work) : re2FullMatch(value, v.pattern)
                    if (matches === undefined) return UNSEARCHED
                    if (!matches) {
                        return said('input.pattern', {
                            message: 'Enter a value that matches the configured pattern.'
                        })
                    }
                } catch (error) {
                    if (!(error instanceof ExpressionError)) throw error
                    return said('input.pattern_broken', {
                        message: 'The configured pattern is invalid. Ask a project builder to fix it.'
                    })
                }
            }
            return undefined
        }
        case 'number': {
            if (typeof value !== 'number' || !Number.isFinite(value))
                return said('input.number', { message: 'Enter a finite number.' })
            if (v.min !== undefined && value < v.min) {
                return said('input.min', {
                    params: { min: v.min },
                    message: `Enter a number no smaller than ${v.min}.`
                })
            }
            if (v.max !== undefined && value > v.max) {
                return said('input.max', {
                    params: { max: v.max },
                    message: `Enter a number no larger than ${v.max}.`
                })
            }
            if (integerInput(input) && !Number.isSafeInteger(value)) {
                return said('input.whole', { message: 'Enter a safe whole number.' })
            }
            const step = v.step ?? 1
            const base = stepBase(input)
            if (!onStep(value, base, step)) {
                return said('input.step', {
                    params: { step, base },
                    message: `Enter a number in increments of ${step} from ${base}.`
                })
            }
            return undefined
        }
        case 'boolean':
            return typeof value === 'boolean'
                ? undefined
                : said('input.boolean', { message: 'Send true or false.' })
        case 'select':
        case 'multiselect': {
            const options = input.options?.static
            if (!options?.length || input.options?.remote)
                return said('input.no_options', {
                    message: 'Ask a project builder to configure static options.'
                })
            const allowed = new Set(options.map((option) => option.value))
            if (input.type === 'select') {
                return typeof value === 'string' && storable(value) && allowed.has(value)
                    ? undefined
                    : said('input.option', { message: 'Choose one of the configured options.' })
            }
            if (
                !Array.isArray(value) ||
                value.length > (v.maxItems ?? options.length) ||
                value.length < (v.minItems ?? 0)
            ) {
                const min = v.minItems ?? 0
                const max = v.maxItems ?? options.length

                return said('input.option_count', {
                    params: { min, max },
                    message: `Choose between ${min} and ${max} options.`
                })
            }
            return new Set(value).size === value.length &&
                value.every((item) => typeof item === 'string' && storable(item) && allowed.has(item))
                ? undefined
                : said('input.options_once', { message: 'Choose only configured options, once each.' })
        }
        case 'datetime': {
            if (typeof value !== 'string' || !rfc3339.safeParse(value).success) return UNREADABLE_TIME
            const at = parseTimestamp(value)
            if (!at) return UNREADABLE_TIME
            if (!now) return undefined
            const offset = at.getTime() - now.getTime()
            if (v.after && offset < (parseDuration(v.after) ?? Infinity)) {
                return said('input.after', {
                    params: { after: v.after },
                    message: `Choose a time at least ${v.after} from now.`
                })
            }
            if (v.before) {
                const maxOffset = parseDuration(v.before) ?? -Infinity
                // Date truncates fractions to milliseconds but the stored RFC 3339 value retains them.
                const extra = /\.\d{3}(\d+)/.exec(value)?.[1] ?? ''
                if (offset > maxOffset || (offset === maxOffset && /[1-9]/.test(extra))) {
                    return said('input.before', {
                        params: { before: v.before },
                        message: `Choose a time at most ${v.before} from now.`
                    })
                }
            }
            return undefined
        }
        default:
            return said('input.type_unsupported', {
                message:
                    'This input type cannot be submitted yet. Ask a project builder to change the action.'
            })
    }
}

/**
 * Why a run that keeps `input`'s configured default would be refused. Nothing is said of an expression, of an
 * empty default (nothing is sent for it), or of a field that cannot be submitted at all. A moment's `after`
 * and `before` count from the run, so they are not judged here.
 */
export function defaultRefusal(input: Input): string | undefined {
    const value = input.default

    if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) return undefined
    // An object that is no list is an expression.
    if (typeof value === 'object' && !Array.isArray(value)) return undefined
    return inputSupported(input) ? checkValue(input, value)?.message : undefined
}

/**
 * Stored input values as expressions read them (07 §4.5): a datetime as a Timestamp, a whole number as int.
 * A field with no stored value is left out.
 */
export function inputsActivation(fields: readonly Input[], values: Readonly<Record<string, unknown>>) {
    return Object.fromEntries(
        fields
            .filter((input) => Object.hasOwn(values, input.key))
            .map((input): [string, unknown] => {
                const value = values[input.key]
                if (input.type === 'datetime' && typeof value === 'string') {
                    return [input.key, parseTimestamp(value)]
                }
                if (input.type === 'number' && typeof value === 'number' && integerInput(input)) {
                    return [input.key, BigInt(value)]
                }
                return [input.key, value]
            })
    )
}

/** Validate every supplied value first. Only validated values can influence conditional visibility. */
export function validateRunInputs(
    fields: readonly Input[],
    submitted: Record<string, unknown>,
    context: Record<string, unknown> & { now: Date },
    work: WorkBudget = newWorkBudget()
): InputResult {
    const issues: RunInputIssue[] = []
    const add = (key: string, wrong: Wrong) =>
        issues.push({
            pointer: `/inputs/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`,
            code: 'invalid_input',
            ...wrong
        })
    const known = new Map(fields.map((input) => [input.key, input]))
    for (const [key, value] of Object.entries(submitted)) {
        const field = known.get(key)
        if (!field) {
            add(
                key,
                said('input.undeclared', {
                    message: 'Remove this input; the action does not declare it.'
                })
            )
        } else if (value !== null) {
            const problem = checkValue(field, value, context.now, work)
            if (problem) add(key, problem)
        }
    }
    if (issues.length) return { ok: false, issues }

    const values: Record<string, RunInputValue> = Object.fromEntries(
        fields.map(({ key }) => [
            key,
            Object.hasOwn(submitted, key) ? (submitted[key] as RunInputValue) : null
        ])
    )
    const activation = { ...context, inputs: inputsActivation(fields, values) }
    let untold = 0
    for (const input of fields) {
        const value = values[input.key]
        let visible = true
        if (input.visibleWhen !== null) {
            try {
                visible = evaluateCondition(input.visibleWhen, activation, 'input.visibleWhen', work)
            } catch (error) {
                if (!(error instanceof ExpressionError)) throw error
                // With the budget of the whole run spent, a value that the condition would have hidden is not
                // to be taken for it being shown.
                if (error.together) {
                    add(input.key, UNJUDGED)
                    untold++
                    continue
                }
                if (error.oversized !== undefined) {
                    // Refused only where the answer matters. Otherwise the run goes on as if it were hidden.
                    if (value !== null || input.required || !inputSupported(input)) {
                        add(input.key, unread(error.oversized))
                        untold++
                    }
                    continue
                }
                // A failed expression must not hide a required field (07 §8.1).
            }
        }
        if (!visible) {
            if (value !== null) {
                add(
                    input.key,
                    said('input.hidden', {
                        message: 'Remove this input; it is not shown for these values.'
                    })
                )
            }
            continue
        }
        if (!inputSupported(input)) {
            add(
                input.key,
                said('input.unsupported', {
                    message: 'This input is not supported yet. Ask a project builder to change the action.'
                })
            )
        } else if (
            input.required &&
            (value === null ||
                (typeof value === 'string' && value.trim() === '') ||
                (Array.isArray(value) && !value.length))
        ) {
            add(input.key, said('input.required', { message: 'Enter a value for this required input.' }))
        }
    }
    if (issues.length) return { ok: false, issues, ...(untold === issues.length && { untold: true }) }

    // Secret fields are not persisted, even when hidden and omitted from the request.
    for (const input of fields) {
        if (input.type === 'secret') delete values[input.key]
    }
    return { ok: true, inputs: values }
}
