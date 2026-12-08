// SPDX-License-Identifier: Apache-2.0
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
            parseConfig({ signer: ADDON, userTokenAudiences: [' client-1 ', '', 3] }, HOOK).userTokenAudiences
        ).toEqual(['client-1'])
        expect(parseConfig({ registration: 'chat_app', audiences: [HOOK, '123'] }, HOOK)).toEqual({
            registration: 'chat_app',
            signer: CHAT_SYSTEM_SIGNER,
            audiences: [HOOK, '123'],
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
        ['an unknown registration', { signer: ADDON, registration: 'bot' }, 'detect it']
    ])('refuses %s with the fix', (_, config, hint) => {
        expect(() => parseConfig(config, HOOK)).toThrow(
            expect.objectContaining({
                options: expect.objectContaining({ hint: expect.stringContaining(hint) })
            })
        )
    })

    it('knows only the two signers Chat uses', () => {
        expect(detectRegistration(ADDON)).toBe('addon')
        expect(detectRegistration(CHAT_SYSTEM_SIGNER)).toBe('chat_app')
        expect(
            detectRegistration('service-1@gcp-sa-gsuiteaddons.iam.gserviceaccount.com/../x')
        ).toBeUndefined()
    })
})
