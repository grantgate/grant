// SPDX-License-Identifier: Apache-2.0
// Environment configuration. The full GRANT_* reference lives in the docs (09 §16).

import { createSetupTokens } from '@grantgate/auth'
import { parseEgressAllowPrivate } from '@grantgate/connector-sdk'
import { z } from 'zod'
import { GrantError } from './error-text.ts'

const base64Key = z
    .string()
    .refine((value) => Buffer.from(value, 'base64').length === 32, 'must be base64 of 32 bytes')

const optional = z
    .string()
    .optional()
    .transform((value) => (value?.trim() ? value.trim() : undefined))

const schema = z.object({
    GRANT_BASE_URL: z.url({ error: 'is required and must be a full URL, such as https://grant.example.com' }),
    GRANT_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    GRANT_DATABASE_URL: z.string().default('file:/data/grant.db'),
    // A comma separated list: the first key encrypts, the rest only decrypt (D-13.2). Sessions and open
    // invitation links are signed with the first alone, so a new first key ends them.
    GRANT_MASTER_KEY: z
        .string({ error: 'is required' })
        .min(1, 'is required')
        .transform((value) => value.split(',').map((key) => key.trim()))
        .pipe(z.array(base64Key).min(1)),
    GRANT_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    GRANT_UPDATE_CHECK: z.stringbool().default(true),
    // What this process runs (D-09.1): `all` serves and works, `web` only serves, `worker` only works.
    GRANT_ROLE: z.enum(['all', 'web', 'worker'], { error: 'must be all, web or worker' }).default('all'),
    // Jobs one process runs at a time, and how long it waits when there are none (09 §16.3).
    GRANT_WORKER_CONCURRENCY: z.coerce
        .number({ error: 'must be a number' })
        .int('must be a whole number')
        .min(1, 'must be at least 1')
        .max(64, 'must be at most 64')
        .default(8),
    GRANT_JOB_POLL_MS: z.coerce
        .number({ error: 'must be a number' })
        .int('must be a whole number')
        .min(100, 'must be at least 100')
        .max(60_000, 'must be at most 60000')
        .default(1000),
    // Open pages one process tells what changed, at most (09 §10).
    GRANT_SSE_MAX_CONNECTIONS: z.coerce
        .number({ error: 'must be a number' })
        .int('must be a whole number')
        .min(1, 'must be at least 1')
        .max(100_000, 'must be at most 100000')
        .default(2000),
    // Login providers (09 §16.2, 12 D-12.24). A provider is on when both its id and secret are set.
    GRANT_AUTH_GITHUB_CLIENT_ID: optional,
    GRANT_AUTH_GITHUB_CLIENT_SECRET: optional,
    GRANT_AUTH_GOOGLE_CLIENT_ID: optional,
    GRANT_AUTH_GOOGLE_CLIENT_SECRET: optional,
    GRANT_AUTH_OIDC_ISSUER: optional.pipe(
        z.url({ protocol: /^https$/, error: 'must be an https:// issuer URL' }).optional()
    ),
    GRANT_AUTH_OIDC_CLIENT_ID: optional,
    GRANT_AUTH_OIDC_CLIENT_SECRET: optional,
    GRANT_AUTH_OIDC_NAME: optional,
    GRANT_AUTH_PASSKEY: z.stringbool().default(true),
    // Preset first-run token for automation; generated and logged once when unset (12 §3.1).
    GRANT_SETUP_TOKEN: optional,
    /** The URL name of the organization `POST /internal/release` serves; unset, the route is off. */
    GRANT_LEGACY_SHIM_ORG: optional,
    // `false` (or 0, or empty), or how many proxies in front of Grant add to X-Forwarded-For (09 §16.1).
    GRANT_TRUST_PROXY: z
        .string()
        .default('false')
        .transform((value, context) => {
            if (['', '0', 'false'].includes(value.trim())) {
                return 0
            }

            const hops = Number(value)

            if (!Number.isInteger(hops) || hops < 1 || hops > 10) {
                context.addIssue({
                    code: 'custom',
                    message:
                        'must be false (or 0) or the number of proxies in front of Grant, from 1 to 10; a list of proxy addresses is not supported yet'
                })
                return z.NEVER
            }

            return hops
        }),
    // Private destinations Grant may call, as exact CIDRs and hostnames; wildcards stop the start (D-13.3).
    GRANT_EGRESS_ALLOW_PRIVATE: z
        .string()
        .optional()
        .transform((value, context) => {
            try {
                return parseEgressAllowPrivate(value)
            } catch (error) {
                context.addIssue({
                    code: 'custom',
                    message: (error as Error).message.replace(/^GRANT_EGRESS_ALLOW_PRIVATE: /, '')
                })
                return z.NEVER
            }
        })
})

/** Both halves of each login provider, or neither. */
const pairs = [
    ['GRANT_AUTH_GITHUB_CLIENT_ID', 'GRANT_AUTH_GITHUB_CLIENT_SECRET'],
    ['GRANT_AUTH_GOOGLE_CLIENT_ID', 'GRANT_AUTH_GOOGLE_CLIENT_SECRET']
] as const
const oidc = ['GRANT_AUTH_OIDC_ISSUER', 'GRANT_AUTH_OIDC_CLIENT_ID', 'GRANT_AUTH_OIDC_CLIENT_SECRET'] as const

const set = (env: NodeJS.ProcessEnv, key: string) => Boolean(env[key]?.trim())

/**
 * Checked on the raw environment, apart from the schema, so they are reported together with every other
 * problem (a schema refinement would not run while another variable is invalid).
 */
function providerIssues(env: NodeJS.ProcessEnv): string[] {
    const issues: string[] = []

    for (const [id, secret] of pairs) {
        if (set(env, id) !== set(env, secret)) {
            const [missing, given] = set(env, id) ? [secret, id] : [id, secret]

            issues.push(`${missing}: is required when ${given} is set`)
        }
    }

    const given = oidc.filter((key) => set(env, key))

    if (given.length > 0 && given.length < oidc.length) {
        for (const key of oidc.filter((name) => !set(env, name))) {
            issues.push(`${key}: is required when ${given.join(', ')} is set`)
        }
    }

    // Checked here rather than at setup, so a bad preset stops the start with the other problems (12 §3.1).
    if (
        set(env, 'GRANT_SETUP_TOKEN') &&
        !createSetupTokens().isWellFormed(env.GRANT_SETUP_TOKEN?.trim() ?? '')
    ) {
        issues.push(
            'GRANT_SETUP_TOKEN: is not a setup token: it must be grant_setup_ followed by 49 letters and digits with a correct checksum. Leave it unset to have one generated'
        )
    }

    return issues
}

export type Config = z.infer<typeof schema>

/** What is wrong with the configuration: names each setting and says how to fix it. */
export class ConfigError extends GrantError {}

/** Fails fast with every problem listed, so a misconfigured instance never half-starts. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
    const parsed = schema.safeParse(env)
    const problems = [
        ...(parsed.success
            ? []
            : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)),
        ...providerIssues(env)
    ]

    if (!parsed.success || problems.length > 0) {
        throw new ConfigError(
            `Grant cannot start, the configuration is invalid:\n${problems.map((problem) => `  ${problem}`).join('\n')}`
        )
    }

    return parsed.data
}
