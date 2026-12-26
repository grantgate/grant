// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config'

// Pure packages must run in a browser-like environment too (09 §5.2).
// Some tests go through a whole budget, about a second each: the timeout is there for what hangs.
export default defineConfig({ test: { environment: 'happy-dom', testTimeout: 60_000 } })
