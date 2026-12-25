// SPDX-License-Identifier: Apache-2.0
// Which run a deploy result of the older release route can be about.

import { describe, expect, it } from 'vitest'
import { chooseRun, type RunReport, runsWithUrl, runUrlKey, type SentRun } from './legacy-release-run.ts'

const NOW = new Date('2026-12-25T00:00:00Z')
const URL_OF = 'https://github.com/acme/web/actions/runs/7'

describe('runUrlKey', () => {
    it.each([
        `${URL_OF}/`,
        `${URL_OF}/attempts/2`,
        `${URL_OF}/attempts/2/`,
        ' HTTPS://GitHub.COM:443/acme/web/actions/runs/7 '
    ])('takes %j for the URL of the run', (url) => {
        expect(runUrlKey(url)).toBe(URL_OF)
    })

    it.each([
        'https://github.com/Acme/web/actions/runs/7',
        `${URL_OF}7`,
        `${URL_OF}?pr=1`,
        'http://github.com/acme/web/actions/runs/7',
        // Only a GitHub run has attempts in its address.
        'https://github.com/acme/web/jobs/7/attempts/2',
        'run 7'
    ])('takes %j for another', (url) => {
        expect(runUrlKey(url)).not.toBe(URL_OF)
    })

    it.each([undefined, null, '', '  '])('is nothing for %j', (value) => {
        expect(runUrlKey(value)).toBeUndefined()
    })

    // As long as the whole body of a request: read for its length alone, or it takes a minute to read.
    it.each([`https://a.test/${'/'.repeat(500_000)}x`, `${URL_OF}${'/'.repeat(3000)}`, 7, ['x']])(
        'is no run’s for what is no address a run has (%#)',
        (value) => {
            expect(runUrlKey(value)).toBeNull()
        }
    )
})

interface Given {
    url?: string | null
    status?: string
    kind?: string
    code?: string
    /** Milliseconds its token still lives; null for none, as of a run nothing was sent for. */
    until?: number | null
    /** Minutes since it ended. */
    ended?: number
    mode?: string
    guarded?: boolean
    reported?: boolean
}

/** A sent run of an action of `kind`: `url` null for no answer yet, `''` for an answer with no URL. */
function sent(
    id: string,
    {
        url = URL_OF,
        status = 'running',
        kind = 'github.workflow_dispatch',
        code,
        until = 1,
        ended,
        mode = 'callback',
        guarded = false,
        reported = false
    }: Given = {}
): SentRun {
    return {
        run: {
            id,
            status,
            externalRef: url === null ? null : { id: '1', ...(url && { url }) },
            result: code ? { error: { code, message: code } } : null,
            callbackTokenExpiresAt: until === null ? null : new Date(NOW.getTime() + until),
            finishedAt: ended === undefined ? null : new Date(NOW.getTime() - ended * 60_000)
        },
        action: { id: 'ship', label: 'Ship it', executor: { kind }, result: { mode } },
        environment: { id: 'prod', name: 'Production', protected: guarded },
        reported
    } as unknown as SentRun
}

/** A checklist being worked through, as Grant leaves one it started: nothing was sent, so it has no token. */
const checklist = (id: string) =>
    sent(id, { kind: 'manual.checklist', url: null, until: null, mode: 'manual' })

const choose = (runs: SentRun[], report: RunReport = {}) => {
    const choice = chooseRun(runs, report, NOW)

    if (choice.kind === 'run') return [choice.sent.run.id, choice.by]
    if (choice.kind === 'several') return ['several', ...choice.runs.map(({ run }) => run.id)]
    if (choice.over) return ['over', ...choice.over.map(({ run }) => run.id)]
    if (choice.ruledOut) return ['ruled out', ...choice.ruledOut.map(({ run }) => run.id)]

    return choice.mightBe ? ['might be', choice.mightBe.run.id] : ['none']
}

const OTHER = { runUrl: 'https://ci.acme.test/jobs/9' }

describe('chooseRun', () => {
    it('takes the run whose URL the report names, whatever its status and its token', () => {
        const ended = sent('a', { status: 'succeeded', until: -1 })

        expect(choose([ended, sent('b', { url: `${URL_OF}0` })], { runUrl: URL_OF })).toEqual(['a', 'url'])
    })

    // Such as the page of a job: it says which run no more than no URL does.
    it('of several with that URL, takes the one that is open as a fallback, when just one is', () => {
        const ended = sent('a', { status: 'succeeded' })
        const named = { runUrl: URL_OF }

        expect(choose([ended, sent('b')], named)).toEqual(['b', 'fallback'])
        expect(choose([sent('a'), sent('b')], named)).toEqual(['several', 'a', 'b'])
        expect(choose([ended, sent('b', { until: 0 })], named)).toEqual(['over', 'a', 'b'])
        expect(choose([ended, sent('b'), sent('c')], named)).toEqual(['several', 'b', 'c'])
    })

    it('takes no other run for a report whose URL is that of a run its names rule out', () => {
        const named = { runUrl: URL_OF, action: 'post' }
        const post = { ...sent('b', { kind: 'http.request', url: '' }), action: { id: 'post' } } as SentRun

        expect(choose([sent('a'), post], named)).toEqual(['ruled out', 'a'])
        // Of two with that URL, the names leave one. The URL is still not its own.
        const other = { ...sent('c'), action: { id: 'post' } } as SentRun
        expect(choose([sent('a'), other], named)).toEqual(['c', 'fallback'])
        expect(runsWithUrl([sent('a'), other], named)).toHaveLength(2)
        expect(runsWithUrl([sent('a'), sent('b', { url: `${URL_OF}0` })], named)).toHaveLength(1)
        expect(runsWithUrl([sent('a', { url: '' }), sent('b', { url: '' })], {})).toEqual([])
    })

    it('takes a URL that cannot be a run’s for one that is no run’s', () => {
        const long = `https://a.test/${'x'.repeat(3000)}`
        const none = { runUrl: null }

        expect(choose([sent('a', { url: long })], none)).toEqual(['none'])
        expect(choose([sent('a')], none)).toEqual(['none'])
        expect(choose([sent('a', { kind: 'http.request', url: '' })], none)).toEqual(['a', 'fallback'])
        expect(choose([sent('a', { url: null })], none)).toEqual(['might be', 'a'])
    })

    it.each([
        ['queued', undefined],
        ['running', undefined],
        ['timed_out', undefined],
        ['dispatch_failed', 'correlation_timeout'],
        ['cancelled', 'cancelled_unconfirmed']
    ])('without a URL, takes the only run that is %s', (status, code) => {
        expect(choose([sent('a', { status, ...(code && { code }) })])).toEqual(['a', 'fallback'])
    })

    it.each([
        ['succeeded', undefined],
        ['failed', undefined],
        ['cancelled', undefined],
        ['dispatch_failed', 'auth_failed']
    ])('without a URL, takes no run that is %s', (status, code) => {
        expect(choose([sent('a', { status, ...(code && { code }) })])).toEqual(['none'])
    })

    it('takes none whose token has run out, and neither of two', () => {
        expect(choose([sent('a', { until: 0 })])).toEqual(['none'])
        expect(choose([sent('a'), sent('b', { url: null })])).toEqual(['several', 'a', 'b'])
    })

    it('with a URL that is no run’s, takes only a run that never learns one', () => {
        expect(choose([sent('a', { kind: 'http.request', url: '' })], OTHER)).toEqual(['a', 'fallback'])
        expect(choose([sent('a', { kind: 'http.request', url: null })], OTHER)).toEqual(['might be', 'a'])
        expect(choose([sent('a', { url: '' })], OTHER)).toEqual(['might be', 'a'])
        // Its URL is known, so the report is of another.
        expect(choose([sent('a')], OTHER)).toEqual(['none'])
        expect(
            choose([sent('a', { kind: 'http.request', url: '' }), sent('b', { url: null })], OTHER)
        ).toEqual(['several', 'a', 'b'])
    })

    it('takes no report for a checklist, and no other run for one that could be its', () => {
        for (const report of [{}, OTHER]) {
            expect(choose([checklist('a')], report)).toEqual(['might be', 'a'])
            expect(choose([checklist('a'), sent('b', { kind: 'http.request', url: '' })], report)).toEqual([
                'several',
                'a',
                'b'
            ])
        }
        // A run that the report’s URL names is still that run.
        expect(choose([checklist('a'), sent('b')], { runUrl: URL_OF })).toEqual(['b', 'url'])
    })

    it('takes a report for no run beside one that just ended with no report of it', () => {
        const open = sent('b', { url: `${URL_OF}0` })
        const over = (given: Given) => sent('a', { status: 'cancelled', ended: 1, ...given })

        expect(choose([over({}), open])).toEqual(['several', 'a', 'b'])
        expect(choose([over({ reported: true }), open])).toEqual(['b', 'fallback'])
        expect(choose([over({ ended: 16 }), open])).toEqual(['b', 'fallback'])
        // Of a shared address too.
        expect(choose([over({}), sent('b')], { runUrl: URL_OF })).toEqual(['several', 'a', 'b'])
    })

    it('takes the run that just ended with no report, where no other could be meant', () => {
        const over = (given: Given = {}) => sent('a', { status: 'cancelled', ended: 1, ...given })
        const long = sent('b', { status: 'succeeded', ended: 16 })

        expect(choose([over(), long])).toEqual(['a', 'fallback'])
        expect(choose([over(), long], { runUrl: URL_OF })).toEqual(['a', 'fallback'])
        // With a URL that is no run’s, by the same rules as an open run.
        expect(choose([over({ kind: 'http.request', url: '' })], OTHER)).toEqual(['a', 'fallback'])
        expect(choose([over({ url: null })], OTHER)).toEqual(['might be', 'a'])
        expect(choose([over()], OTHER)).toEqual(['none'])
        expect(choose([over({ reported: true })])).toEqual(['none'])
        expect(choose([over({ ended: 16 })])).toEqual(['none'])
    })

    // It started nothing, so no deploy of it is there to report.
    it('takes no report for a run whose dispatch the provider refused', () => {
        const refused = sent('a', { status: 'dispatch_failed', code: 'auth_failed', ended: 1, url: null })
        const open = sent('b')

        expect(choose([refused, open])).toEqual(['b', 'fallback'])
        expect(choose([refused])).toEqual(['none'])
        expect(choose([refused, open], OTHER)).toEqual(['none'])
    })

    it.each(['timed_out', 'dispatch_failed'])(
        'counts a run that %s over 15 minutes ago only where a report may still end it',
        (status) => {
            const late = (given: Given) =>
                sent('a', { status, code: 'correlation_timeout', ended: 16, reported: true, ...given })

            expect(choose([late({})])).toEqual(['a', 'fallback'])
            expect(choose([late({ mode: 'provider_status' })])).toEqual(['none'])
            expect(choose([late({ mode: 'manual' })])).toEqual(['none'])
            expect(choose([late({ guarded: true })])).toEqual(['none'])
            // Within them it can still be noted on.
            expect(choose([late({ mode: 'manual', ended: 14 })])).toEqual(['a', 'fallback'])
        }
    )

    it('says of a shared address that none of its runs can take a result, not that two can', () => {
        const over = sent('a', { status: 'succeeded' })
        const named = { runUrl: URL_OF, action: 'ship' }
        const other = { ...sent('b', { status: 'failed' }), action: { id: 'post' } } as SentRun

        expect(choose([over, sent('b', { status: 'failed' })], named)).toEqual(['over', 'a', 'b'])
        expect(choose([over, other], named)).toEqual(['over', 'a'])
    })

    it.each([
        [{ action: 'SHIP' }, ['a', 'fallback']],
        [{ action: 'ship it', environment: 'production' }, ['a', 'fallback']],
        [{ action: 'post' }, ['none']],
        [{ environment: 'staging' }, ['none']],
        [{ runUrl: URL_OF, environment: 'staging' }, ['ruled out', 'a']]
    ] as const)('rules out a run that the report names otherwise: %j', (report, expected) => {
        expect(choose([sent('a')], report)).toEqual(expected)
    })

    it('rules out a run nobody can name when the report names one', () => {
        const unread = { run: sent('a').run }

        expect(choose([unread], { action: 'ship' })).toEqual(['none'])
        expect(choose([unread])).toEqual(['a', 'fallback'])
    })
})
