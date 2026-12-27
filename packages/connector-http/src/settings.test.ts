// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { readConfig } from './config.ts'
import { HTTP_REQUEST_SETTINGS } from './settings.ts'

/** What a run would do with these settings. */
function read(config: unknown) {
    const found = readConfig(config, (value) => (typeof value === 'string' ? [value] : undefined))
    const { success, ...rest } = found.config

    return { ...rest, success: [199, 200, 299, 300].map(success), issues: found.issues }
}

describe('the declared settings of http.request', () => {
    // A default has to be what leaving the setting out does: a form shows it as set.
    it('declare as each default what leaving the setting out means', () => {
        const defaults = Object.fromEntries(
            HTTP_REQUEST_SETTINGS.flatMap((setting) =>
                setting.default === undefined ? [] : [[setting.key, setting.default]]
            )
        )

        expect(Object.keys(defaults).length).toBeGreaterThan(5)
        expect(read(defaults)).toEqual(read({}))
        // A group that is there and says nothing is the same as none.
        expect(read({ success: {} })).toEqual(read({}))
    })
})
