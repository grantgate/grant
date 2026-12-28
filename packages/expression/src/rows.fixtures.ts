// SPDX-License-Identifier: Apache-2.0
// Rows for the tests of writing and reading them.
import {
    type ConditionRow,
    type ConditionRows,
    ROW_FIELDS,
    type RowField,
    type RowOp,
    rowOps,
    writeRows
} from './rows-write.ts'

type BuiltIn = keyof typeof ROW_FIELDS

export const fields = Object.keys(ROW_FIELDS) as BuiltIn[]

export const valueFor = (field: RowField, op: RowOp, text = 'a') => {
    if (['yes', 'no', 'empty', 'not_empty'].includes(op)) return undefined
    if (ROW_FIELDS[field as BuiltIn] === 'number') return 0

    return op === 'one_of' || op === 'not_one_of' ? [text, 'b'] : text
}

export const rowFor = (field: RowField, op: RowOp, text?: string): ConditionRow => {
    const value = valueFor(field, op, text)

    return { field, op, ...(value !== undefined && { value }) } as ConditionRow
}

export const every = fields.flatMap((field) => rowOps(field).map((op) => rowFor(field, op)))

export const all = (...items: ConditionRows['items']): ConditionRows => ({ join: 'all', items })
export const any = (...items: ConditionRows['items']): ConditionRows => ({ join: 'any', items })

export const textFor = (rows: ConditionRows) => {
    const written = writeRows(rows)

    if (!('source' in written)) throw new Error(written.refused)

    return written.source
}

export const patch: ConditionRow = { field: 'release.version.patch', op: 'is', value: 0 }
export const mobile: ConditionRow = { field: 'release.type', op: 'is', value: 'mobile' }
export const branch: ConditionRow = { field: 'release.commit.branch', op: 'starts_with', value: 'release/' }
export const live: ConditionRow = { field: 'environment.id', op: 'is', value: 'production' }
export const guardedBranch = 'release.commit.branch != null && release.commit.branch.startsWith("release/")'
export const guardedLive = 'environment != null && environment.id == "production"'

/** A release with nothing that may be missing, for an action without an environment. */
export const bare = {
    release: {
        type: 'web',
        source: 'api',
        version: { major: null, minor: null, patch: null, prerelease: null },
        commit: { branch: null }
    },
    environment: null
}
