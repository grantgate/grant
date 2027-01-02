// SPDX-License-Identifier: Apache-2.0
// What a sentence says to write in place of a URL, held to the rule that judges what is then written.

import { targetFault } from '@grantgate/config-model'
import { expect } from 'vitest'

const HOW_IT_POSTS = 'set “How it posts” to “Through an incoming webhook”'
const SECRET = 'the name of the secret that holds'

/** A channel of Google Chat, as the sentence is told of it: following the sentence is not refused again. */
export function expectAdviceTaken(sentence: string | undefined, mode: 'app' | 'webhook' | undefined) {
    const channel = { kind: 'google_chat', ...(mode && { mode }) }
    const space = sentence?.match(/spaces\/[A-Za-z0-9_-]+/)?.[0]

    expect(sentence).toContain(SECRET)
    expect(targetFault({ ...channel, mode: 'webhook', target: 'RELEASE_HOOK_URL' })).toBeUndefined()

    if (mode === 'webhook') {
        expect(sentence).not.toContain('space')
        return
    }

    expect(targetFault({ ...channel, target: space })).toBeUndefined()
    expect(space).toBeDefined()
    // A secret's name is no target here, so the sentence has the way of posting changed before it asks one.
    expect(targetFault({ ...channel, target: 'RELEASE_HOOK_URL' })).toBe('space')
    expect(sentence).toContain(HOW_IT_POSTS)
    expect(sentence?.indexOf(HOW_IT_POSTS)).toBeLessThan(sentence?.indexOf(SECRET) ?? 0)
}
