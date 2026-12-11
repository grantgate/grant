// SPDX-License-Identifier: Apache-2.0
import type { ConnectionRow } from '@grantgate/db'
import { describe, expect, it } from 'vitest'
import { createConnectionTester } from './connection-test.ts'
import type { TestResult } from './connector-runtime.ts'

const checkedAt = new Date('2026-12-11T10:00:00Z')
const row = (rowVersion: number) => ({ id: 'c1', orgId: 'o1', kind: 'github', rowVersion }) as ConnectionRow
const ok: TestResult = { status: 'ok', detail: null, checks: [], checkedAt }

describe('connection tester', () => {
    const setup = (result: TestResult | undefined, recordAs = true) => {
        const recorded: Array<{ id: string; rowVersion: number }> = []
        const releases: Array<() => void> = []
        let tests = 0
        const tester = createConnectionTester({
            store: {
                recordConnectionStatus: async (_scope, id, status) => {
                    recorded.push({ id, rowVersion: status.rowVersion })
                    return recordAs
                }
            },
            test: async () => {
                tests += 1
                await new Promise<void>((resolve) => releases.push(resolve))
                return result
            }
        })

        return { tester, recorded, releases, tests: () => tests }
    }

    it('joins a running test of the same version without asking admit, and records once', async () => {
        const { tester, recorded, releases, tests } = setup(ok)
        let admitted = 0
        const admit = () => {
            admitted += 1
            return true
        }
        const first = tester.test(row(1), { admit })
        const second = tester.test(row(1), { admit })

        for (const release of releases) release()

        expect(await first).toEqual({ result: ok, recorded: true })
        expect(await second).toEqual({ result: ok, recorded: true })
        expect(tests()).toBe(1)
        expect(admitted).toBe(1)
        expect(recorded).toEqual([{ id: 'c1', rowVersion: 1 }])
    })

    it('tests a newer version apart, and starts nothing admit refuses', async () => {
        const { tester, releases, tests } = setup(ok)
        const older = tester.test(row(1))

        expect(await tester.test(row(2), { admit: () => false })).toBe('limited')
        const newer = tester.test(row(2), { admit: () => true })

        for (const release of releases) release()
        await Promise.all([older, newer])
        expect(tests()).toBe(2)
    })

    it('records nothing for a connector without a test, and says when a result was not recorded', async () => {
        const untestable = setup(undefined)
        const pending = untestable.tester.test(row(1))

        untestable.releases[0]?.()
        expect(await pending).toBeUndefined()
        expect(untestable.recorded).toEqual([])

        const changed = setup(ok, false)
        const stale = changed.tester.test(row(1))

        changed.releases[0]?.()
        expect(await stale).toEqual({ result: ok, recorded: false })
    })

    it('starts a new test once the last one of that version has finished', async () => {
        const { tester, releases, tests } = setup(ok)
        const first = tester.test(row(1))

        releases[0]?.()
        await first
        const again = tester.test(row(1))

        releases[1]?.()
        await again
        expect(tests()).toBe(2)
    })
})
