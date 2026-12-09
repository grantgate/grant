// SPDX-License-Identifier: Apache-2.0
// The browser side of the passkey ceremonies Better Auth's passkey plugin runs (12 §4.1).

import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import type { Api } from './api.ts'

type RegistrationOptions = Parameters<typeof startRegistration>[0]['optionsJSON']
type AuthenticationOptions = Parameters<typeof startAuthentication>[0]['optionsJSON']

export async function registerPasskey(api: Api, name: string) {
    const optionsJSON = (await api.passkeyRegisterOptions()) as RegistrationOptions

    await api.passkeyRegister(await startRegistration({ optionsJSON }), name)
}

export async function signInWithPasskey(api: Api) {
    const optionsJSON = (await api.passkeySignInOptions()) as AuthenticationOptions

    await api.passkeySignIn(await startAuthentication({ optionsJSON }))
}

/** A name for the passkey that says where it was made, such as `Chrome on macOS`. */
export function passkeyName(userAgent: string): string {
    const browser = /Edg\//.test(userAgent)
        ? 'Edge'
        : /Firefox\//.test(userAgent)
          ? 'Firefox'
          : /Chrome\//.test(userAgent)
            ? 'Chrome'
            : /Safari\//.test(userAgent)
              ? 'Safari'
              : 'Browser'
    const system = /Windows/.test(userAgent)
        ? 'Windows'
        : /Android/.test(userAgent)
          ? 'Android'
          : /iPhone|iPad/.test(userAgent)
            ? 'iOS'
            : /Mac OS X/.test(userAgent)
              ? 'macOS'
              : /Linux/.test(userAgent)
                ? 'Linux'
                : ''

    return system ? `${browser} on ${system}` : browser
}
