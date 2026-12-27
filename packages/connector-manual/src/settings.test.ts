// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { readChecklist } from './checklist.ts'
import { CHECKLIST_SETTINGS } from './settings.ts'

const defaultsOf = (settings: readonly { key: string; default?: unknown }[]) =>
    Object.fromEntries(
        settings.flatMap((each) => (each.default === undefined ? [] : [[each.key, each.default]]))
    )

describe('the declared settings of manual.checklist', () => {
    // A default has to be what leaving the setting out does: a form shows it as set.
    it('declare as each default what leaving the setting out means', () => {
        const items = CHECKLIST_SETTINGS.find(({ key }) => key === 'items')
        const fields = items && 'fields' in items ? items.fields : []
        const item = { id: 'smoke', text: 'Run the smoke test' }

        expect(Object.keys(defaultsOf(CHECKLIST_SETTINGS))).toHaveLength(4)
        expect(readChecklist(defaultsOf(CHECKLIST_SETTINGS))).toEqual(readChecklist({}))
        expect(Object.keys(defaultsOf(fields))).toEqual(['required'])
        expect(readChecklist({ items: [{ ...item, ...defaultsOf(fields) }] })).toEqual(
            readChecklist({ items: [item] })
        )
    })
})
