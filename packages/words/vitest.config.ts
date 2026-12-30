// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config'

// Pure packages must run in a browser-like environment too (09 §5.2).
export default defineConfig({ test: { environment: 'happy-dom' } })
