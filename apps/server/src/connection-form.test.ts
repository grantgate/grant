// SPDX-License-Identifier: Apache-2.0
// Settings and secrets checked against what a connector declares (11 D-11.28), for a connector that
// declares little: what it says must still tell the person what to do.

import type { ConnectionManifest } from '@grantgate/connector-sdk'
import { describe, expect, it } from 'vitest'
import { checkConfig, checkSecrets } from './connection-form.ts'

const bare: ConnectionManifest = { fields: [], secrets: [], setup: { kind: 'form' } }

describe('the connection form check', () => {
    it('says a connector takes no settings or secrets, rather than listing none', () => {
        expect(checkConfig('Foo', bare, { url: 'x' }).issues[0]?.message).toBe(
            'Foo connections take no settings'
        )
        expect(checkSecrets('Foo', bare, ['TOKEN'], new Set(['TOKEN']))[0]?.message).toBe(
            'Foo connections keep no secrets'
        )
    })

    it('says a choice without options cannot be made', () => {
        const manifest: ConnectionManifest = {
            ...bare,
            fields: [{ key: 'mode', label: 'Mode', help: '', type: 'choice' }]
        }

        expect(checkConfig('Foo', manifest, { mode: 'a' }).issues[0]?.message).toBe(
            'Mode: This connector offers no choices for it'
        )
    })
})
