// SPDX-License-Identifier: Apache-2.0
// Every way a run can stand with no start time, as its row holds it. The writers that leave these rows are
// driven in apps/server.

import { RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { runUnstarted, type StoredRunStart } from './run-unstarted.ts'

const run = (status: RunStatus, over: Partial<StoredRunStart> = {}): StoredRunStart => ({
    status,
    startedAt: null,
    dispatchUncertain: false,
    keepsToken: false,
    errorCode: null,
    errorStatus: null,
    foundAtProvider: false,
    reportedBack: false,
    ...over
})

const answered = (errorStatus: number) => run('dispatch_failed', { keepsToken: true, errorStatus })

describe('runUnstarted', () => {
    it.each([
        ['made and not yet queued', run('created'), 'not_yet'],
        ['waiting for approval', run('awaiting_approval'), 'not_yet'],
        ['held back', run('blocked'), 'not_yet'],
        ['queued and not sent', run('queued'), 'not_yet'],
        ['queued, and sent with no answer', run('queued', { dispatchUncertain: true }), 'not_known'],
        ['rejected', run('rejected'), 'never'],
        ['expired', run('expired'), 'never'],
        ['cancelled before it was sent', run('cancelled'), 'never'],
        [
            'cancelled while Grant did not know whether it was sent',
            run('cancelled', { keepsToken: true, errorCode: 'cancelled_unconfirmed' }),
            'not_known'
        ],
        ['never sent, such as one the preflight refused', run('dispatch_failed'), 'never'],
        [
            'given up by the search for it',
            run('dispatch_failed', { keepsToken: true, errorCode: 'correlation_timeout' }),
            'not_known'
        ],
        [
            'failed with a token and no answer to show',
            run('dispatch_failed', { keepsToken: true }),
            'not_known'
        ],
        ['timed out with its send never confirmed', run('timed_out', { keepsToken: true }), 'not_known'],
        ['running with no start on record', run('running', { keepsToken: true }), 'not_known'],
        ['succeeded with no start on record', run('succeeded'), 'not_known'],
        ['failed with no start on record', run('failed'), 'not_known']
    ])('says of a run %s', (_what, stored, said) => {
        expect(runUnstarted(stored)).toBe(said)
    })

    it.each([
        400, 401, 402, 403, 404, 405, 406, 407, 410, 411, 412, 413, 414, 415, 421, 422, 426, 428, 429, 431,
        451
    ])('says `never` of a send answered with a plain %i', (status) => {
        expect(runUnstarted(answered(status))).toBe('never')
    })

    // A proxy may give up after it passed the request on, a conflict may be with what is already under way,
    // and what is not listed is not taken to say no.
    it.each([200, 302, 408, 409, 416, 417, 418, 423, 424, 425, 499, 500, 502, 504])(
        'does not know of a send answered with %i',
        (status) => {
            expect(runUnstarted(answered(status))).toBe('not_known')
        }
    )

    it('does not know of a run with a report of its own, whatever ended it', () => {
        for (const status of RUN_STATUSES) {
            expect(runUnstarted(run(status, { reportedBack: true }))).toBe('not_known')
        }
        const refused = { keepsToken: true, errorStatus: 422, reportedBack: true }
        expect(runUnstarted(run('dispatch_failed', refused))).toBe('not_known')
    })

    it('says nothing of a run that has a start time, however it stands', () => {
        for (const status of RUN_STATUSES) {
            expect(runUnstarted(run(status, { startedAt: new Date(0), dispatchUncertain: true }))).toBeNull()
        }
    })

    it('never says `never` of what may have left or be at the provider', () => {
        for (const status of RUN_STATUSES) {
            expect(runUnstarted(run(status, { dispatchUncertain: true }))).toBe('not_known')
            expect(runUnstarted(run(status, { foundAtProvider: true }))).toBe('not_known')
            // A token kept with no answer from the provider to say it refused.
            expect(runUnstarted(run(status, { keepsToken: true }))).not.toBe('never')
        }
    })
})
