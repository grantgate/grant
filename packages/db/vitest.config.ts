// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config'

// D1 runs in a local workerd process (miniflare), which takes a few seconds to start.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 60_000 } })
