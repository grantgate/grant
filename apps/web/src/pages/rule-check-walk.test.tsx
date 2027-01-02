// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type RuleProblem, type TriedTag } from '../api.ts'
import type { Builder } from './configure.tsx'
import { useRuleCheck } from './rule-check.ts'

const base = () => ({
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'web-v*' } }
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['web'], environments: ['production'] },
            executor: { kind: 'manual.checklist' }
        }
    ]
})
const WHEN = [
    'release.version.pach == 0',
    'release.version.patch == 0',
    'true',
    'release.version.patch ==',
    '   '
]
const REASON = ['', '   ', 'Why this one.', 'Bad reason']
const random = (seed: number) => () => {
    seed += 0x6d2b79f5
    let at = seed
    at = Math.imul(at ^ (at >>> 15), at | 1)
    at ^= at + Math.imul(at ^ (at >>> 7), at | 61)
    return ((at ^ (at >>> 14)) >>> 0) / 4_294_967_296
}
type Current = {
    when: string
    reason: string
    typing: boolean
    sample: TriedTag | undefined
    rest: { actions: unknown[]; releaseTypes: unknown[] }
    canEdit: boolean
}
let current: Current
let view: ReturnType<typeof useRuleCheck> | undefined
let root: Root
let container: HTMLDivElement
let inFlight: number
let mostInFlight: number
let failedTyping: boolean
let forceLate: boolean
let withoutEdit: boolean
let canEdit: boolean
let next: () => number
let requests: number
const problem = (field: 'when' | 'reason', message: string): RuleProblem => ({
    code: 'CEL-101',
    severity: 'error',
    message,
    path: `rules[0].${field}`,
    pointer: ['rules', 0, field]
})
const reply = (document: unknown) => {
    const rule = (document as { rules?: Array<{ when?: string; reason?: string }> }).rules?.[0]
    const problems: RuleProblem[] = []
    if (rule?.when?.includes('pach')) problems.push(problem('when', 'There is no `pach` on a version.'))
    if (rule?.reason?.includes('Bad')) problems.push(problem('reason', 'A bad reason.'))
    return { rules: [{ ruleId: 'patch', problems }], releases: [], warnings: [] }
}
const testRules = async (_project: string, document: unknown, kinds: unknown[] = []) => {
    const typing = kinds.length === 0
    requests += 1
    if (!canEdit) withoutEdit = true
    inFlight += 1
    mostInFlight = Math.max(mostInFlight, inFlight)
    const rolled = Math.floor(next() * 6)
    const mode = forceLate ? 4 : rolled
    try {
        if (mode === 0) {
            failedTyping = false
            return reply(document)
        }
        if (mode === 1) {
            failedTyping = typing
            throw new ApiError(500, 'internal', 'It broke.')
        }
        if (mode === 2) {
            const busy = new ApiError(429, 'rate_limited', 'Another test.')
            busy.retryAfter = 1
            failedTyping = typing
            throw busy
        }
        if (mode === 3) {
            const busy = new ApiError(429, 'rate_limited', 'Too many tests.')
            busy.retryAfter = 60
            failedTyping = typing
            throw busy
        }
        if (mode === 4) {
            const late = await new Promise((resolve) => setTimeout(() => resolve(reply(document)), 300))
            failedTyping = false
            return late
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 300))
        failedTyping = typing
        throw new ApiError(500, 'internal', 'It broke late.')
    } finally {
        inFlight -= 1
    }
}
const builder = (): Builder =>
    ({
        project: 'web',
        organization: 'o-1',
        viewer: 'u-owner',
        stopped: false,
        archived: false,
        client: { testRules } as unknown as Builder['client'],
        document: {
            ...base(),
            ...current.rest,
            rules: [
                {
                    id: 'patch',
                    name: 'Patch',
                    when: current.when,
                    reason: current.reason,
                    then: { recommend: 'deploy' },
                    appliesTo: { releaseTypes: [], environments: [] }
                }
            ]
        },
        published: undefined,
        canEdit: current.canEdit,
        canConfigure: true,
        issues: [],
        edit: () => undefined,
        flush: async () => true,
        setUnfinished: () => {},
        drops: 0
    }) as Builder
function Harness() {
    view = useRuleCheck(builder(), 'patch', current.when, current.reason, current.typing, current.sample)
    return null
}
const paint = async () => {
    canEdit = current.canEdit
    await act(async () => {
        root.render(<Harness />)
    })
}
const advance = async (ms: number) => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
    })
}
const settle = async () => {
    for (let round = 0; round < 3; round += 1) await advance(62_000)
}
const check = (seed: number) => {
    const chosen = current
    const answer = view?.answer
    for (const problem of answer?.problems ?? []) {
        const field = problem.pointer[2]
        if (field === 'when') expect(answer?.when).toBe(chosen.when)
        if (field === 'reason') expect(answer?.reason).toBe(chosen.reason)
    }
    const shown = answer !== undefined || view?.settled === true
    const failure = view?.unsaid !== undefined
    if (!shown && !failure) {
        expect(
            current.typing || view?.paused || view?.waiting,
            `seed ${seed}: nothing shown, coming or said: ${JSON.stringify(view)}`
        ).toBe(true)
    }
    if (!current.typing && !view?.paused && !failure) {
        expect(view?.settled, `seed ${seed}: not settled for the text written: ${JSON.stringify(view)}`).toBe(
            true
        )
    }
    expect(
        failedTyping && view?.unsaid !== undefined,
        `seed ${seed}: a typing failure stayed over the full check`
    ).toBe(false)
    expect(mostInFlight, `seed ${seed}: two requests at once`).toBeLessThanOrEqual(1)
    expect(withoutEdit, `seed ${seed}: a request without the right to edit`).toBe(false)
}
beforeEach(() => {
    vi.useFakeTimers()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})
afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.useRealTimers()
})
const seeds = Array.from({ length: 200 }, (_, at) => at + 1)
describe('a walked rule check', () => {
    it.each(seeds)('settles after seed %i', async (seed) => {
        next = random(seed)
        requests = 0
        inFlight = 0
        mostInFlight = 0
        withoutEdit = false
        failedTyping = false
        forceLate = false
        canEdit = true
        current = {
            when: WHEN[0] as string,
            reason: '',
            typing: false,
            sample: undefined,
            rest: { actions: base().actions, releaseTypes: base().releaseTypes },
            canEdit: true
        }
        await paint()
        for (let step = 0; step < 12; step += 1) {
            const op = Math.floor(next() * 10)
            if (op === 0) current.when = WHEN[Math.floor(next() * WHEN.length)] as string
            else if (op === 1) current.reason = REASON[Math.floor(next() * REASON.length)] as string
            else if (op === 2) current.typing = !current.typing
            else if (op === 3) {
                current.rest = {
                    actions: [{ ...base().actions[0], label: `Deploy ${Math.floor(next() * 3)}` }],
                    releaseTypes: base().releaseTypes
                }
            } else if (op === 4) current.sample = next() < 0.5 ? undefined : { tag: 'v9.0.0' }
            else if (op === 5) current.canEdit = next() < 0.7
            else if (op === 6) {
                await paint()
                await act(async () => view?.again())
            } else await advance(300)
            await paint()
            await advance(Math.floor(next() * 900))
        }
        if (seed % 25 === 0) {
            // A full check in flight while the text is edited to blank spaces, then leaving the box.
            current.reason = ''
            current.typing = false
            current.canEdit = true
            await paint()
            forceLate = true
            await advance(850)
            current.reason = '   '
            await paint()
            forceLate = false
            await advance(900)
        }
        current.typing = false
        current.canEdit = true
        await paint()
        await settle()
        expect(requests, `seed ${seed}: no request at all`).toBeGreaterThan(0)
        check(seed)
    })
})
