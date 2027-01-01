// SPDX-License-Identifier: Apache-2.0
// A page says whom it acts for. Every tab shares the session cookie, so someone else may have signed in since
// the page was opened, and what it sends would be done as them.

import { said } from '@grantgate/words'
import { APIError } from 'better-auth/api'

/** Names the person a request is made for. A request without it is for whoever is signed in. */
export const VIEWER_HEADER = 'x-grant-viewer'

const CHANGED = said('auth.session_changed.change', {
    title: 'Signed in as someone else',
    detail: 'Another account is signed in now, so nothing was changed. Reload the page to work with it.'
})

/** What every route says to a request made for someone who is not the one signed in. */
export const SESSION_CHANGED = {
    code: 'auth.session_changed',
    title: CHANGED.title,
    message: CHANGED.detail,
    words: CHANGED.words
} as const

/** Whether the request was made for someone other than `userId`, who is signed in. */
export function actsForAnother(headers: Headers | undefined, userId: string): boolean {
    const viewer = headers?.get(VIEWER_HEADER) ?? null

    return viewer !== null && viewer !== userId
}

/** For a route of Better Auth: refuses such a request. */
export function refuseAnotherViewer(headers: Headers | undefined, userId: string): void {
    if (!actsForAnother(headers, userId)) return

    const { code, message, words } = SESSION_CHANGED
    throw new APIError('CONFLICT', { code, message, words })
}
