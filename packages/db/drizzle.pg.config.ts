// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'drizzle-kit'

export default defineConfig({
    dialect: 'postgresql',
    schema: ['./src/schema/pg.ts', './src/schema/pg-auth.ts'],
    out: './migrations/pg'
})
