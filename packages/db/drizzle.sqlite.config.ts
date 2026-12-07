// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'drizzle-kit'

export default defineConfig({
    dialect: 'sqlite',
    schema: ['./src/schema/sqlite.ts', './src/schema/sqlite-auth.ts'],
    out: './migrations/sqlite'
})
