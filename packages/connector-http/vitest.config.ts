// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config'

// Connectors run on Node and Workers, both of which have Web Crypto and fetch's Request and Response.
export default defineConfig({ test: { environment: 'node' } })
