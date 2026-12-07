// SPDX-License-Identifier: Apache-2.0
// Environment configuration. The full GRANT_* reference lives in the docs (09 §16).

import { z } from 'zod'

const base64Key = z
    .string()
    .refine((value) => Buffer.from(value, 'base64').length === 32, 'must be base64 of 32 bytes')

const schema = z.object({
    GRANT_BASE_URL: z.url({ error: 'is required and must be a full URL, such as https://grant.example.com' }),
    GRANT_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    GRANT_DATABASE_URL: z.string().default('file:/data/grant.db'),
    // A comma separated list: the first key encrypts, the rest only decrypt (D-13.2).
    GRANT_MASTER_KEY: z
        .string({ error: 'is required' })
        .min(1, 'is required')
        .transform((value) => value.split(',').map((key) => key.trim()))
        .pipe(z.array(base64Key).min(1)),
    GRANT_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    GRANT_UPDATE_CHECK: z.stringbool().default(true)
})

export type Config = z.infer<typeof schema>

/** Fails fast with every problem listed, so a misconfigured instance never half-starts. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
    const parsed = schema.safeParse(env)

    if (!parsed.success) {
        const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)

        throw new Error(`Grant cannot start, the configuration is invalid:\n${problems.join('\n')}`)
    }

    return parsed.data
}
