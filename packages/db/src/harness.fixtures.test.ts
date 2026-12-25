// SPDX-License-Identifier: Apache-2.0
import { Worker } from 'node:worker_threads'
import { expect, it } from 'vitest'
import './harness.fixtures.ts'

it('sleeps through a notify that brings no value, as a late one of the D1 test proxy does', async () => {
    const handle = new Int32Array(new SharedArrayBuffer(4))
    // Wakes the waiter with nothing stored, and answers only a while later.
    const helper = new Worker(
        `const { workerData: handle } = require('node:worker_threads')
        while (Atomics.notify(handle, 0) === 0) {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
        Atomics.store(handle, 0, 1)
        Atomics.notify(handle, 0)`,
        { eval: true, workerData: handle }
    )

    Atomics.wait(handle, 0, 0)

    expect(Atomics.load(handle, 0)).toBe(1)
    await helper.terminate()
})
