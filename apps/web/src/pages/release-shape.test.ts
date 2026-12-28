// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { ActionOffer, Blocked, ListedRun } from '../api.ts'
import { i18n } from '../i18n.ts'
import { gateOf, latestRuns, layoutOf, nextPlace, otherBuild, type Placed } from './release-shape.ts'

const t = i18n.getFixedT(null, 'operate')

const offer = (id: string, patch: Partial<ActionOffer> = {}): ActionOffer => ({
    id,
    label: id,
    style: 'default',
    dangerous: false,
    recommended: false,
    recommendReason: null,
    warnings: [],
    inputs: [],
    confirm: null,
    reasonRequired: false,
    stepUp: false,
    approvalsRequired: 0,
    blocked: null,
    ...patch
})
const place = (id: string, order: number, ...actions: ActionOffer[]): Placed => ({
    environment: { id, name: id, protected: false, color: 'teal', order },
    lastSucceeded: null,
    blocked: null,
    actions
})
const places = (...orders: number[]) => orders.map((order, at) => place(`p${at}`, order, offer('ship')))
const run = (
    number: number,
    environment: string,
    status: ListedRun['status'],
    releaseRevision: number | null = 2
): ListedRun => ({
    id: `r${number}`,
    number,
    status,
    releaseRevision,
    action: { id: 'ship', label: 'Ship' },
    environment: { id: environment, name: environment },
    requester: { id: 'u-1', name: 'Alice' },
    createdAt: '2026-12-10T09:00:00.000Z',
    external: null
})

const words: Record<string, Blocked> = {
    frozen: {
        code: 'run.freeze_active',
        title: 'Frozen',
        detail: 'Wait.',
        freezeReason: 'Holiday.',
        freezeEndsAt: null
    },
    locked: {
        code: 'run.lock_conflict',
        title: 'Locked',
        detail: 'Wait.',
        holder: { id: 'r-1', number: 1, status: 'running' }
    },
    forbidden: { code: 'auth.forbidden', permission: 'action.run', title: 'No', detail: 'Ask.' },
    unlisted: { code: 'run.not_in_run_list', title: 'Not on the list', detail: 'Ask.' },
    unavailable: { code: 'run.unavailable', title: 'Unavailable', detail: 'No.' }
}

describe('layoutOf', () => {
    it('lies one place down', () => {
        expect(layoutOf(places(0))).toMatchObject({ shape: 'one', columns: 1 })
    })

    it('stands two to four side by side, without placing them one by one', () => {
        const layout = layoutOf(places(0, 1, 2, 3))

        expect(layout).toMatchObject({ shape: 'row', columns: 4 })
        expect(layout.at.size).toBe(0)
    })

    it('stacks the second step behind one rail, beside the first', () => {
        const layout = layoutOf(places(0, 1, 1, 1))

        expect(layout).toMatchObject({ shape: 'fork', columns: 2, rows: 3 })
        expect([...layout.at.values()]).toEqual([
            { column: 1, row: 1, last: true },
            { column: 2, row: 1, last: false },
            { column: 2, row: 2, last: false },
            { column: 2, row: 3, last: true }
        ])
        expect([...layout.forked]).toEqual(['p1', 'p2', 'p3'])
    })

    it('stacks a fork that is not the second of two steps as a column of its own', () => {
        const layout = layoutOf(places(0, 0, 1))

        expect(layout).toMatchObject({ shape: 'row', columns: 2 })
        expect([...layout.at.values()].map(({ column, row }) => [column, row])).toEqual([
            [1, 1],
            [1, 2],
            [2, 1]
        ])
    })

    it('lays the places of one step alone one under another', () => {
        const layout = layoutOf(places(0, 0))

        expect(layout).toMatchObject({ shape: 'one', columns: 1 })
        expect([...layout.forked]).toEqual(['p0', 'p1'])
    })

    it('stands the line upright from five places', () => {
        expect(layoutOf(places(0, 1, 2, 3, 4))).toMatchObject({ shape: 'upright', columns: 1 })
    })
})

describe('gateOf', () => {
    const gate = (...actions: ActionOffer[]) => gateOf(place('p', 0, ...actions), t)

    it('is open where something can be pressed without an approval', () => {
        expect(gate(offer('a'), offer('b', { approvalsRequired: 2 }))).toEqual({
            state: 'open',
            title: 'Open'
        })
    })

    it('asks for the fewest approvals where everything that can be pressed needs some', () => {
        expect(gate(offer('a', { approvalsRequired: 2 }), offer('b', { approvalsRequired: 1 }))).toEqual({
            state: 'approval',
            title: 'Needs 1 approval'
        })
        expect(gate(offer('a', { approvalsRequired: 2 }))?.title).toBe('Needs 2 approvals')
    })

    it('is shut and says why where nothing can be pressed', () => {
        const all = (word: string) =>
            gate(offer('a', { blocked: words[word] }), offer('b', { blocked: words[word] }))

        expect(all('frozen')).toEqual({ state: 'frozen', title: 'Frozen' })
        expect(all('locked')).toEqual({ state: 'locked', title: 'Locked' })
        expect(all('unavailable')).toEqual({ state: 'shut', title: 'Nothing can run here now' })
        expect(gate(offer('a', { blocked: words.frozen }), offer('b', { blocked: words.locked }))).toEqual({
            state: 'shut',
            title: 'Nothing can run here now'
        })
    })

    it('says nothing where there is no action', () => {
        expect(gate()).toBeUndefined()
    })

    // A refusal for the person stands in for a freeze or a lock, so only the approvals are still known.
    it('tells a person who may press nothing here of the approvals, and never that it is open', () => {
        const refused = (approvalsRequired: number) =>
            offer('a', { approvalsRequired, blocked: words.forbidden })

        expect(gate(refused(2), refused(1))).toEqual({ state: 'approval', title: 'Needs 1 approval' })
        expect(gate(refused(1), refused(0))).toBeUndefined()
    })

    it('takes the run list’s refusal as the person’s own, like a missing permission', () => {
        const refused = (approvalsRequired: number, blocked = words.unlisted) =>
            offer('b', { approvalsRequired, blocked })

        expect(gate(refused(0))).toBeUndefined()
        expect(gate(refused(2), refused(1, words.forbidden))).toEqual({
            state: 'approval',
            title: 'Needs 1 approval'
        })
        // What the person may press says how the gate stands.
        expect(gate(offer('a'), refused(0))).toEqual({ state: 'open', title: 'Open' })
        expect(gate(offer('a', { blocked: words.frozen }), refused(0))).toEqual({
            state: 'frozen',
            title: 'Frozen'
        })
    })

    it('is shut where the place itself cannot be judged', () => {
        expect(
            gateOf(
                {
                    ...place('p', 0),
                    blocked: { code: 'run.policy_unavailable', title: 'Policy unavailable', detail: 'x' }
                },
                t
            )
        ).toEqual({ state: 'shut', title: 'Policy unavailable' })
    })
})

describe('latestRuns and nextPlace', () => {
    it('keeps the newest run of each place', () => {
        const latest = latestRuns(
            [run(3, 'p0', 'failed'), run(5, 'p0', 'succeeded'), run(4, 'p1', 'running')],
            2
        )

        expect(latest.get('p0')?.number).toBe(5)
        expect(latest.get('p1')?.number).toBe(4)
    })

    it('is the first place with something to press that this release has not succeeded in', () => {
        const all = places(0, 1, 2)

        expect(nextPlace(all, latestRuns([], 2), 2)).toBe('p0')
        expect(nextPlace(all, latestRuns([run(1, 'p0', 'succeeded')], 2), 2)).toBe('p1')
        expect(nextPlace(all, latestRuns([run(1, 'p0', 'failed')], 2), 2)).toBe('p0')
    })

    it('falls back to the first place with something to press, or the first there is', () => {
        const all = [place('a', 0), place('b', 1, offer('ship'))]

        expect(nextPlace(all, latestRuns([run(1, 'b', 'succeeded')], 2), 2)).toBe('b')
        expect(nextPlace([place('a', 0)], latestRuns([], 2), 2)).toBe('a')
        expect(nextPlace([], latestRuns([], 2), 2)).toBeUndefined()
    })

    it('counts the newest run of this build, and keeps an earlier one only where there is no other', () => {
        const latest = latestRuns(
            [run(5, 'p0', 'succeeded', 1), run(4, 'p0', 'failed'), run(3, 'p1', 'succeeded', 1)],
            2
        )

        expect(latest.get('p0')?.number).toBe(4)
        expect(latest.get('p1')?.number).toBe(3)
    })

    it.each(['running', 'queued', 'awaiting_approval', 'blocked'] as const)(
        'puts nothing further along the line next while a run of this build is %s',
        (status) => {
            const all = places(0, 1, 2)
            expect(nextPlace(all, latestRuns([run(1, 'p0', status)], 2), 2)).toBe('p0')

            // Also while the place takes no other run for now.
            const held = [
                place('p0', 0, offer('ship', { blocked: words.locked })),
                place('p1', 1, offer('ship'))
            ]
            expect(nextPlace(held, latestRuns([run(1, 'p0', status)], 2), 2)).toBe('p0')
            // A run of an earlier build holds nothing up.
            expect(nextPlace(held, latestRuns([run(1, 'p0', status, 1)], 2), 2)).toBe('p1')
        }
    )

    it('still has the rest of that step next, and whatever was not done before it', () => {
        const fork = places(0, 1, 1)
        const beside = [run(1, 'p0', 'succeeded'), run(2, 'p1', 'running')]
        expect(nextPlace(fork, latestRuns(beside, 2), 2)).toBe('p2')

        const line = places(0, 1, 2)
        const behind = [run(1, 'p0', 'failed'), run(2, 'p1', 'running')]
        expect(nextPlace(line, latestRuns(behind, 2), 2)).toBe('p0')
        expect(nextPlace(line, latestRuns(beside, 2), 2)).toBe('p1')
    })

    it('does not take what an earlier build did for this one', () => {
        const all = places(0, 1, 2)
        const rebuilt = latestRuns([run(1, 'p0', 'succeeded', 1)], 2)
        // A run that kept no build cannot be told to be of this one.
        const unknown = latestRuns([run(1, 'p0', 'succeeded', null)], 2)

        expect(nextPlace(all, rebuilt, 2)).toBe('p0')
        expect(nextPlace(all, unknown, 2)).toBe('p0')
        expect(otherBuild(rebuilt.get('p0'), 2)).toBe(1)
        expect(otherBuild(unknown.get('p0'), 2)).toBeUndefined()
        expect(otherBuild(run(2, 'p0', 'succeeded'), 2)).toBeUndefined()
    })
})
