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
    said,
    type ValidationIssue,
    type Words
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
export type ChecklistRead =
    | { ok: true; checklist: Checklist }
    | { ok: false; problem: string; path: string; words: Words }

/** What is wrong with a setting: `message` is `problem` with the full stop that is not part of it. */
type Problem = { message: string; words: Words }

class Unusable extends Error {
    readonly path: string
    readonly words: Words

    constructor({ message, words }: Problem, path: string) {
        super(message.slice(0, -1))
        this.path = path
        this.words = words
    }
}

/** `at` is the setting as a message names it, such as `config.items[0].text`. */
const unusable = (at: string, problem: Problem): never => {
    throw new Unusable(problem, at.replace(/\[(\d+)\]/g, '.$1'))
}

/** What no database stores in JSON: NUL, and half of a surrogate pair. */
const HALF_CHARACTER = /[\uD800-\uDFFF]/gu
const storable = (text: string) => !text.includes('\u0000') && text.search(HALF_CHARACTER) < 0
const unstorable = (at: string) =>
    said('executor.manual.unusable_checklist.unstorable', {
        params: { at },
        message: `\`${at}\` holds a NUL or half of a character (an unpaired surrogate): write it without.`
    })

/** The start of a key, fit to be kept in a message: cut between characters, never through one. */
const quotable = (key: string) =>
    Array.from(key).slice(0, 40).join('').replaceAll('\u0000', '\uFFFD').replace(HALF_CHARACTER, '\uFFFD')

/** An object with none but these keys: a misspelt setting must not quietly become its default. */
function settings(value: unknown, at: string, known: readonly string[]): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        const problem = said('executor.manual.unusable_checklist.object', {
            params: { at },
            message: `\`${at}\` must be an object.`
        })

        return unusable(at, problem)
    }
    const unknown = Object.keys(value).find((key) => !known.includes(key))
    if (unknown !== undefined) {
        const params = { at, key: quotable(unknown) }
        const problem = said('executor.manual.unusable_checklist.unknown', {
            params,
            message: `\`${at}.${params.key}\` is not a setting.`
        })

        return unusable(at, problem)
    }

    return value as Record<string, unknown>
}

/** A text that a run can keep. */
function keptText(value: unknown, at: string, limit: number): string {
    if (typeof value !== 'string' || value.length > limit) {
        const problem = said('executor.manual.unusable_checklist.text', {
            params: { at, limit },
            message: `\`${at}\` must be a text of at most ${limit} characters.`
        })

        return unusable(at, problem)
    }
    return storable(value) ? value : unusable(at, unstorable(at))
}

const flag = (value: unknown, at: string): boolean => {
    if (value === undefined) return true
    if (typeof value === 'boolean') return value
    const problem = said('executor.manual.unusable_checklist.flag', {
        params: { at },
        message: `\`${at}\` must be true or false.`
    })

    return unusable(at, problem)
}

function itemId(id: unknown, at: string): string {
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ITEM_ID_LENGTH) {
        const problem = said('executor.manual.unusable_checklist.id', {
            params: { at, max: MAX_ITEM_ID_LENGTH },
            message: `\`${at}\` must be a text of 1 to ${MAX_ITEM_ID_LENGTH} characters.`
        })

        return unusable(at, problem)
    }
    // It would not be a key of its own in what the run keeps.
    if (id === '__proto__') {
        const problem = said('executor.manual.unusable_checklist.proto', {
            params: { at },
            message: `\`${at}\` cannot be \`__proto__\`: give the item another.`
        })

        return unusable(at, problem)
    }
    return storable(id) ? id : unusable(at, unstorable(at))
}

function itemsOf(value: unknown): ChecklistItem[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_CHECKLIST_ITEMS) {
        const problem = said('executor.manual.unusable_checklist.items', {
            params: { max: MAX_CHECKLIST_ITEMS },
            message: `\`config.items\` must be a list of at most ${MAX_CHECKLIST_ITEMS} items.`
        })

        return unusable('config.items', problem)
    }

    const seen = new Set<string>()

    return value.map((entry, index) => {
        const at = `config.items[${index}]`
        const { id: written, text, required } = settings(entry, at, ['id', 'text', 'required'])
        const id = itemId(written, `${at}.id`)
        if (seen.has(id)) {
            const problem = said('executor.manual.unusable_checklist.duplicate', {
                params: { at: `${at}.id` },
                message: `\`${at}.id\` is used by an earlier item: give each its own.`
            })

            return unusable(`${at}.id`, problem)
        }
        seen.add(id)
        if (typeof text !== 'string' || !text.trim()) {
            const problem = said('executor.manual.unusable_checklist.no_text', {
                params: { at: `${at}.text` },
                message: `\`${at}.text\` must say what to do.`
            })

            return unusable(`${at}.text`, problem)
        }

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

    const problem = said('executor.manual.unusable_checklist.completed_by', {
        params: { roles: [...PROJECT_ROLES] },
        message: `\`config.completedBy\` must be \`requester\`, \`runners\` or a list of roles (${PROJECT_ROLES.join(', ')}).`
    })

    return unusable('config.completedBy', problem)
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
        if (error instanceof Unusable) {
            return { ok: false, problem: error.message, path: error.path, words: error.words }
        }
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
                  words: read.words,
                  path: read.path
              }
          ]
}
