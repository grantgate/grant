// SPDX-License-Identifier: Apache-2.0
// The settings of a `manual.checklist` action, as a run of it reads them. They are free-form in the config
// document, so what a run could not be worked through with is refused here, not found halfway: when the
// action is published, and again when a run is started or worked on. The templates of `instructions` and of
// each item's `text` are rendered by the server when a run starts, and those two limits hold for what comes
// out as well. Every other setting is read as written.

import {
    type ExecutorValidationInput,
    PROJECT_ROLES,
    type ProjectRole,
    type ValidationIssue
} from '@grantgate/connector-sdk'

export const MAX_INSTRUCTIONS_LENGTH = 5000
export const MAX_ITEM_TEXT_LENGTH = 5000
export const MAX_CHECKLIST_ITEMS = 30
export const MAX_ITEM_ID_LENGTH = 100

export interface ChecklistItem {
    id: string
    text: string
    /** Whether the run can succeed without it. An item that does not say is required. */
    required: boolean
}

export interface Checklist {
    /** Markdown: whatever shows it makes it safe to show. */
    instructions: string
    items: ChecklistItem[]
    /** Who may tick and finish: who asked for the run, who may run the action, or who holds one of these. */
    completedBy: 'requester' | 'runners' | ProjectRole[]
    /** Whether succeeding needs every required item ticked. */
    requireAllRequired: boolean
}

/**
 * `problem` names the setting and what it must be. It quotes no value. `path` leads to that setting from the
 * action's executor, such as `config.items.0.text`; of a key that is no setting, to what holds it.
 */
export type ChecklistRead = { ok: true; checklist: Checklist } | { ok: false; problem: string; path: string }

class Unusable extends Error {
    readonly path: string

    constructor(problem: string, path: string) {
        super(problem)
        this.path = path
    }
}

/** `at` is the setting as a message names it, such as `config.items[0].text`. */
const unusable = (at: string, problem: string): never => {
    throw new Unusable(problem, at.replace(/\[(\d+)\]/g, '.$1'))
}

/** What no database stores in JSON: NUL, and half of a surrogate pair. */
const HALF_CHARACTER = /[\uD800-\uDFFF]/gu
const storable = (text: string) => !text.includes('\u0000') && text.search(HALF_CHARACTER) < 0
const HOLDS_UNSTORABLE = 'holds a NUL or half of a character (an unpaired surrogate): write it without'

/** The start of a key, fit to be kept in a message: cut between characters, never through one. */
const quotable = (key: string) =>
    Array.from(key).slice(0, 40).join('').replaceAll('\u0000', '\uFFFD').replace(HALF_CHARACTER, '\uFFFD')

/** An object with none but these keys: a misspelt setting must not quietly become its default. */
function settings(value: unknown, at: string, known: readonly string[]): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return unusable(at, `\`${at}\` must be an object`)
    const unknown = Object.keys(value).find((key) => !known.includes(key))
    if (unknown !== undefined) return unusable(at, `\`${at}.${quotable(unknown)}\` is not a setting`)

    return value as Record<string, unknown>
}

/** A text that a run can keep. */
function keptText(value: unknown, at: string, limit: number): string {
    if (typeof value !== 'string' || value.length > limit)
        return unusable(at, `\`${at}\` must be a text of at most ${limit} characters`)
    return storable(value) ? value : unusable(at, `\`${at}\` ${HOLDS_UNSTORABLE}`)
}

const flag = (value: unknown, at: string): boolean => {
    if (value === undefined) return true
    return typeof value === 'boolean' ? value : unusable(at, `\`${at}\` must be true or false`)
}

function itemId(id: unknown, at: string): string {
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ITEM_ID_LENGTH)
        return unusable(at, `\`${at}\` must be a text of 1 to ${MAX_ITEM_ID_LENGTH} characters`)
    // It would not be a key of its own in what the run keeps.
    if (id === '__proto__') return unusable(at, `\`${at}\` cannot be \`__proto__\`: give the item another`)
    return storable(id) ? id : unusable(at, `\`${at}\` ${HOLDS_UNSTORABLE}`)
}

function itemsOf(value: unknown): ChecklistItem[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_CHECKLIST_ITEMS)
        return unusable(
            'config.items',
            `\`config.items\` must be a list of at most ${MAX_CHECKLIST_ITEMS} items`
        )

    const seen = new Set<string>()

    return value.map((entry, index) => {
        const at = `config.items[${index}]`
        const { id: written, text, required } = settings(entry, at, ['id', 'text', 'required'])
        const id = itemId(written, `${at}.id`)
        if (seen.has(id))
            return unusable(`${at}.id`, `\`${at}.id\` is used by an earlier item: give each its own`)
        seen.add(id)
        if (typeof text !== 'string' || !text.trim())
            return unusable(`${at}.text`, `\`${at}.text\` must say what to do`)

        return {
            id,
            text: keptText(text, `${at}.text`, MAX_ITEM_TEXT_LENGTH),
            required: flag(required, `${at}.required`)
        }
    })
}

function completersOf(value: unknown): Checklist['completedBy'] {
    if (value === undefined) return 'runners'
    if (value === 'requester' || value === 'runners') return value
    const isRole = (role: unknown): role is ProjectRole =>
        (PROJECT_ROLES as readonly unknown[]).includes(role)
    if (Array.isArray(value) && value.length && value.every(isRole)) return [...new Set(value)]

    return unusable(
        'config.completedBy',
        `\`config.completedBy\` must be \`requester\`, \`runners\` or a list of roles (${PROJECT_ROLES.join(', ')})`
    )
}

export function readChecklist(config: unknown): ChecklistRead {
    try {
        // Each read from what was given, none from a copy: a test sees by those reads which settings are taken.
        const {
            instructions = '',
            items,
            completedBy,
            requireAllRequired
        } = settings(config, 'config', ['instructions', 'items', 'completedBy', 'requireAllRequired'])
        return {
            ok: true,
            checklist: {
                instructions: keptText(instructions, 'config.instructions', MAX_INSTRUCTIONS_LENGTH),
                items: itemsOf(items),
                completedBy: completersOf(completedBy),
                requireAllRequired: flag(requireAllRequired, 'config.requireAllRequired')
            }
        }
    } catch (error) {
        if (error instanceof Unusable) return { ok: false, problem: error.message, path: error.path }
        throw error
    }
}

/** What a configuration is told of a checklist no run could be started with (CFG-502): the first fault. */
export function validateChecklist({ config }: ExecutorValidationInput): ValidationIssue[] {
    const read = readChecklist(config)

    return read.ok
        ? []
        : [
              {
                  code: 'executor.manual.unusable_checklist',
                  severity: 'error',
                  message: `${read.problem}.`,
                  path: read.path
              }
          ]
}
