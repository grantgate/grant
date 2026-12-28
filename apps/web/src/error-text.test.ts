// SPDX-License-Identifier: Apache-2.0

import { expect, it } from 'vitest'
import { ApiError, errorOf } from './api.ts'
import { whyText } from './error-text.ts'

it('keeps the hint of a server that says no more than what to do', async () => {
    const error = await errorOf(new Response(JSON.stringify({ hint: 'Restart it.' }), { status: 502 }))

    expect(whyText(error)).toBe('The server answered 502. Try again. Restart it.')
})

it('says what an error says where it has no words of ours', () => {
    expect(whyText(new ApiError(409, 'x', 'It moved.', 'Read it again.'))).toBe('It moved. Read it again.')
})

it('has nothing to say of a failure with no reason', () => {
    expect(whyText(undefined)).toBe('')
})
