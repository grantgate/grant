// SPDX-License-Identifier: Apache-2.0
import { mergeConfig } from 'vite'
import { defineConfig } from 'vitest/config'
import vite from './vite.config.ts'

// The page tests wait for real pauses in typing, and a busy CI machine has taken over 5 s, the usual limit, for one
// of them. A test that is cut off also fails the rest of its file.
export default defineConfig((env) => mergeConfig(vite(env), { test: { testTimeout: 20_000 } }))
