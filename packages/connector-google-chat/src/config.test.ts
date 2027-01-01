// SPDX-License-Identifier: Apache-2.0
import type { ConnectorError } from '@grantgate/connector-sdk'
import { untold } from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { CHAT_SYSTEM_SIGNER, detectRegistration, parseConfig } from './config.ts'

const HOOK = 'https://grant.example.com/hooks/c1'
const ADDON = 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'

describe('parseConfig', () => {
    it('detects the registration from the signer and defaults the audience to the hook URL', () => {
        expect(parseConfig({ signer: ADDON }, HOOK)).toEqual({
            registration: 'addon',
            signer: ADDON,
            audiences: [HOOK],
            userTokenAudiences: []
        })
        expect(
            parseConfig({ signer: ADDON, userTokenAudiences: [' client-1 '] }, HOOK).userTokenAudiences
        ).toEqual(['client-1'])
        expect(parseConfig({ registration: 'chat_app', audiences: ['123456789012'] }, HOOK)).toEqual({
            registration: 'chat_app',
            signer: CHAT_SYSTEM_SIGNER,
            audiences: ['123456789012'],
            userTokenAudiences: []
        })
    })

    it.each([
        ['no signer', {}, 'Service Account Email'],
        [
            'a signer that does not sign Chat requests',
            { signer: 'someone@example.com' },
            'Chat API configuration'
        ],
        ['a lookalike add-on signer', { signer: `x${ADDON}.evil.example` }, 'Chat API configuration'],
        ['an unknown registration', { signer: ADDON, registration: 'bot' }, 'detect it'],
        ['a Chat app without its project number', { signer: CHAT_SYSTEM_SIGNER }, 'Project Number'],
        [
            'a Chat app with the endpoint as audience',
            { signer: CHAT_SYSTEM_SIGNER, audiences: [HOOK] },
            'Project Number'
        ],
        ['audiences that are not a list', { signer: ADDON, audiences: '123456789012' }, 'on its own'],
        [
            'user token audiences that are not a list',
            { signer: ADDON, userTokenAudiences: 'client-id' },
            'on its own'
        ],
        ['an empty audience', { signer: ADDON, audiences: [''] }, 'on its own'],
        [
            'an add-on registration with the Chat system account as signer',
            { registration: 'addon', signer: CHAT_SYSTEM_SIGNER, audiences: ['123456789012'] },
            'Clear the registration'
        ],
        [
            'a Chat app registration with another signer',
            { registration: 'chat_app', signer: 'someone@example.com', audiences: ['1'] },
            'Chat API configuration'
        ]
    ])('refuses %s with the fix', (_, config, hint) => {
        expect(() => parseConfig(config, HOOK)).toThrow(
            expect.objectContaining({
                options: expect.objectContaining({ hint: expect.stringContaining(hint) })
            })
        )

        // And is named, with nothing its English does not hold.
        try {
            parseConfig(config, HOOK)
        } catch (thrown) {
            const { message, options } = thrown as ConnectorError

            expect(untold({ message, hint: options.hint, words: options.words })).toEqual([])
        }
    })

    it('treats a cleared registration as absent, as the hints say', () => {
        for (const registration of ['', '  ', null]) {
            expect(parseConfig({ signer: ADDON, registration }, HOOK).registration).toBe('addon')
        }
    })

    it('knows only the two signers Chat uses', () => {
        expect(detectRegistration(ADDON)).toBe('addon')
        expect(detectRegistration(CHAT_SYSTEM_SIGNER)).toBe('chat_app')
        expect(
            detectRegistration('service-1@gcp-sa-gsuiteaddons.iam.gserviceaccount.com/../x')
        ).toBeUndefined()
    })
})
