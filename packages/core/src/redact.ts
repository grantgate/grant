// SPDX-License-Identifier: Apache-2.0
// What a workflow or a provider says, as it may be stored: recognisable credentials hidden (.plan/13 §16.2).

import { redactSecrets } from '@grantgate/config-model'

export { redactSecrets }

/**
 * A provider's text as it may be kept: recognisable credentials hidden first, so that a cut leaves no part of
 * one, then nothing a database refuses (NUL, unpaired surrogates), and at most `max` characters.
 */
export function storedText(text: string, max: number): string {
    const safe = redactSecrets(text)
        .replaceAll('\u0000', '\uFFFD')
        .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')

    return Array.from(safe).slice(0, max).join('')
}
