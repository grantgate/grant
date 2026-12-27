// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { manifest } from './index.ts'
import { CHECKLIST_SETTINGS } from './settings.ts'

describe('manual checklist manifest', () => {
    it('is a built-in executor that needs no connection to be set up', () => {
        expect(manifest).toMatchObject({
            id: 'manual',
            displayName: 'Manual checklist',
            capabilities: ['executor']
        })
        expect(manifest.connection).toBeUndefined()
    })

    it('declares one executor that works only in manual mode and sends nothing anywhere', () => {
        expect(manifest.executors).toEqual([
            {
                kind: 'manual.checklist',
                displayName: 'Manual checklist',
                description: 'Tracks a checklist completed in Grant without calling an external provider.',
                mapping: { target: 'none', valueType: 'json', secretsAllowed: 'none' },
                resultModes: ['manual'],
                defaultResultMode: 'manual',
                supportsCancel: false,
                supportsStatus: false,
                correlation: 'none',
                snippet: false,
                settings: CHECKLIST_SETTINGS
            }
        ])
    })
})
