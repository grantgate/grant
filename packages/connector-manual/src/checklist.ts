// SPDX-License-Identifier: Apache-2.0
// The settings of a `manual.checklist` action, as a run of it reads them. They are free-form in the config
// document, so what a run could not be worked through with is refused here, not found halfway. The templates
// of `instructions` and of each item's `text` are rendered by the server when a run starts, and those two
// limits hold for what comes out as well. Every other setting is read as written.

import { PROJECT_ROLES, type ProjectRole } from '@grantgate/connector-sdk'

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

/** `problem` names the setting and what it must be. It quotes no value. */
export type ChecklistRead = { ok: true; checklist: Checklist } | { ok: false; problem: string }

class Unusable extends Error {}

const unusable = (problem: string): never => {
    throw new Unusable(problem)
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
        return unusable(`\`${at}\` must be an object`)
    const unknown = Object.keys(value).find((key) => !known.includes(key))
    if (unknown !== undefined) return unusable(`\`${at}.${quotable(unknown)}\` is not a setting`)

    return value as Record<string, unknown>
}

/** A text that a run can keep. */
function keptText(value: unknown, at: string, limit: number): string {
    if (typeof value !== 'string' || value.length > limit)
        return unusable(`\`${at}\` must be a text of at most ${limit} characters`)
    return storable(value) ? value : unusable(`\`${at}\` ${HOLDS_UNSTORABLE}`)
}

const flag = (value: unknown, at: string): boolean => {
    if (value === undefined) return true
    return typeof value === 'boolean' ? value : unusable(`\`${at}\` must be true or false`)
}

function itemId(id: unknown, at: string): string {
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ITEM_ID_LENGTH)
        return unusable(`\`${at}\` must be a text of 1 to ${MAX_ITEM_ID_LENGTH} characters`)
    // It would not be a key of its own in what the run keeps.
    if (id === '__proto__') return unusable(`\`${at}\` cannot be \`__proto__\`: give the item another`)
    return storable(id) ? id : unusable(`\`${at}\` ${HOLDS_UNSTORABLE}`)
}

function itemsOf(value: unknown): ChecklistItem[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_CHECKLIST_ITEMS)
        return unusable(`\`config.items\` must be a list of at most ${MAX_CHECKLIST_ITEMS} items`)

    const seen = new Set<string>()

    return value.map((entry, index) => {
        const at = `config.items[${index}]`
        const { id: written, text, required } = settings(entry, at, ['id', 'text', 'required'])
        const id = itemId(written, `${at}.id`)
        if (seen.has(id)) return unusable(`\`${at}.id\` is used by an earlier item: give each its own`)
        seen.add(id)
        if (typeof text !== 'string' || !text.trim()) return unusable(`\`${at}.text\` must say what to do`)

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
        `\`config.completedBy\` must be \`requester\`, \`runners\` or a list of roles (${PROJECT_ROLES.join(', ')})`
    )
}

export function readChecklist(config: unknown): ChecklistRead {
    try {
        const { instructions = '', ...rest } = settings(config, 'config', [
            'instructions',
            'items',
            'completedBy',
            'requireAllRequired'
        ])
        return {
            ok: true,
            checklist: {
                instructions: keptText(instructions, 'config.instructions', MAX_INSTRUCTIONS_LENGTH),
                items: itemsOf(rest.items),
                completedBy: completersOf(rest.completedBy),
                requireAllRequired: flag(rest.requireAllRequired, 'config.requireAllRequired')
            }
        }
    } catch (error) {
        if (error instanceof Unusable) return { ok: false, problem: error.message }
        throw error
    }
}
