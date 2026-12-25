// SPDX-License-Identifier: Apache-2.0
// A report that comes with no run token takes the same guarded path as `finish`.

import type { ResultMode } from '@grantgate/config-model'
import { beforeEach, describe, expect, it } from 'vitest'
import {
    type CallbackPorts,
    finishRunByReport,
    type GuardedRunDetail,
    joinReportedWords,
    noteRunByReport,
    type ReportedBy,
    splitReportedWords
} from './run-callback.ts'
import { fakeTokens, fixedClock, type MemoryRuns, memoryRuns, storeClock } from './runs.fixtures.ts'

let clock: ReturnType<typeof fixedClock>
let runs: MemoryRuns
let ports: CallbackPorts
let mode: ResultMode | undefined

const by: ReportedBy = {
    source: 'legacy_shim',
    report: 'r-1',
    status: 'succeeded',
    requestedBy: 'sam',
    takenSince: new Date(0)
}

beforeEach(() => {
    clock = fixedClock()
    runs = memoryRuns(clock)
    mode = 'callback'
    ports = {
        results: runs,
        resultMode: async () => mode,
        tokens: fakeTokens(),
        clock: storeClock(clock),
        onResultIssue() {}
    }
    runs.add({
        id: 'r1',
        status: 'running',
        callbackTokenHash: 'hash(tok-1)',
        callbackTokenExpiresAt: new Date(clock.now().getTime() + 3600_000)
    })
})

const read = async () => (await runs.getRunDetail('r1')) as GuardedRunDetail
const finish = async (mayEnd = true) =>
    finishRunByReport(ports, await read(), { status: 'succeeded', note: 'done' }, by, { mayEnd })

const legacy = {
    actor: 'system:legacy_shim',
    payload: { source: 'legacy_shim', report: 'r-1', status: 'succeeded', requestedBy: 'sam', note: 'done' }
}

it('ends a run whose workflow reports, saying who reported it', async () => {
    expect(await finish()).toMatchObject({ ok: true, run: { status: 'succeeded' } })
    expect(runs.events).toMatchObject([{ type: 'status_changed', ...legacy }])
})

it.each([
    ['provider_status'],
    ['manual'],
    // `finish` ends these two; this does not.
    ['fire_and_forget'],
    [undefined]
] as const)('only notes it on a run of result mode %s', async (of) => {
    mode = of

    expect(await finish()).toMatchObject({ ok: false, status: 409 })
    expect((await read()).status).toBe('running')
    expect(runs.events).toMatchObject([{ type: 'callback_event', ...legacy }])
})

it.each([['callback'], ['manual']] as const)(
    'only notes it where it may not end the run, of result mode %s',
    async (of) => {
        mode = of
        Object.assign(runs.runs.get('r1') as object, { status: 'queued', dispatchUncertain: true })

        expect(await finish(false)).toMatchObject({ ok: false, status: 409 })
        expect(await read()).toMatchObject({ status: 'queued', version: 1 })
        expect(runs.events).toMatchObject([{ type: 'callback_event', ...legacy }])
    }
)

it('notes it where it may not end the run without asking how the run takes results', async () => {
    ports.resultMode = async () => {
        throw new Error('The admitted revision cannot be read')
    }

    expect(await finish(false)).toMatchObject({ ok: false, status: 409 })
    expect(runs.events).toMatchObject([{ type: 'callback_event', ...legacy }])
    // Where it might end the run, it must know.
    expect(await finish(true)).toMatchObject({ ok: false, status: 503 })
})

it('shows that a run a person finishes has started, as `finish` does', async () => {
    mode = 'manual'
    Object.assign(runs.runs.get('r1') as object, { status: 'queued', dispatchUncertain: true })

    expect(await finish()).toMatchObject({ ok: false, status: 409 })
    expect((await read()).status).toBe('running')
    expect(runs.events).toMatchObject([
        { type: 'status_changed', actor: 'system:legacy_shim', payload: { source: 'legacy_shim' } },
        { type: 'callback_event', ...legacy }
    ])
    // The report is taken only once it is noted: were that write to fail, it has to be taken when sent again.
    expect(runs.events[0]?.payload).toEqual({ source: 'legacy_shim' })
})

it('adds a note to a run that already ended, within the time it takes events', async () => {
    Object.assign(runs.runs.get('r1') as object, { status: 'failed', finishedAt: clock.now() })

    expect(await noteRunByReport(ports, await read(), { note: 'done' }, by)).toMatchObject({ ok: true })
    expect(runs.events).toMatchObject([{ type: 'callback_event', ...legacy }])
})

it('ends nothing once the run token has run out', async () => {
    clock.advance(3600_000)

    expect(await finish()).toMatchObject({ ok: false, status: 401 })
    expect(runs.events).toEqual([])
})

describe('the words of a report, kept as one note', () => {
    it.each([
        { title: 'Deployed', note: 'All good\nsecond line' },
        { title: 'Deployed' },
        { note: 'All good' },
        { title: 'Deployed', note: 'Deployed' },
        {}
    ])('are read back from it, as %j', (words) => {
        const kept = joinReportedWords(words) || undefined

        expect(splitReportedWords(words.title, kept)).toEqual(words)
    })

    it('are the whole note where it does not start with the title', () => {
        expect(splitReportedWords('Deploy', 'Deployed by hand')).toEqual({
            title: 'Deploy',
            note: 'Deployed by hand'
        })
    })
})
