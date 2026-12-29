// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createChangeFeed } from './changes.ts'
import type { Change } from './ports.ts'

const run: Change = { kind: 'run', runId: 'r1' }

describe('the feed of one process', () => {
    it('tells every listener, until it stops listening', () => {
        const feed = createChangeFeed()
        const heard: Change[] = []
        const also: Change[] = []
        const stop = feed.listen((change) => heard.push(change))
        feed.listen((change) => also.push(change))

        feed.tell(run)
        stop()
        stop()
        feed.tell({ kind: 'reset' })

        expect(heard).toEqual([run])
        expect(also).toEqual([run, { kind: 'reset' }])
    })

    it('goes on past a listener that throws, and says so', () => {
        const failures: unknown[] = []
        const feed = createChangeFeed((error) => failures.push(error))
        const heard: Change[] = []
        feed.listen(() => {
            throw new Error('broken')
        })
        feed.listen((change) => heard.push(change))

        expect(() => feed.tell(run)).not.toThrow()
        expect(heard).toEqual([run])
        expect(failures).toEqual([new Error('broken')])
    })
})
