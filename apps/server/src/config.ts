// SPDX-License-Identifier: Apache-2.0
// Environment configuration. The full GRANT_* reference lives in the docs (09 §16).

import { parseEgressAllowPrivate } from '@grantgate/connector-sdk'
import { z } from 'zod'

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
    // A comma separated list: the first key encrypts, the rest only decrypt (D-13.2).
    GRANT_MASTER_KEY: z
        .string({ error: 'is required' })
        .min(1, 'is required')
        .transform((value) => value.split(',').map((key) => key.trim()))
        .pipe(z.array(base64Key).min(1)),
    GRANT_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    GRANT_UPDATE_CHECK: z.stringbool().default(true),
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
    // `false`, or how many proxies in front of Grant add to X-Forwarded-For (09 §16.1).
    GRANT_TRUST_PROXY: z
        .string()
        .default('false')
        .transform((value, context) => {
            if (value === 'false') {
                return 0
            }

            const hops = Number(value)

            if (!Number.isInteger(hops) || hops < 1 || hops > 10) {
                context.addIssue({
                    code: 'custom',
                    message: 'must be false or the number of proxies in front of Grant, from 1 to 10'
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

const checked = schema.superRefine((config, context) => {
    for (const [id, secret] of pairs) {
        if (Boolean(config[id]) !== Boolean(config[secret])) {
            context.addIssue({
                code: 'custom',
                path: [config[id] ? secret : id],
                message: `is required when ${config[id] ? id : secret} is set`
            })
        }
    }

    const given = oidc.filter((key) => config[key])

    if (given.length > 0 && given.length < oidc.length) {
        for (const key of oidc.filter((name) => !config[name])) {
            context.addIssue({
                code: 'custom',
                path: [key],
                message: `is required when ${given.join(', ')} is set`
            })
        }
    }
})

export type Config = z.infer<typeof schema>

/** Fails fast with every problem listed, so a misconfigured instance never half-starts. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
    const parsed = checked.safeParse(env)

    if (!parsed.success) {
        const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)

        throw new Error(`Grant cannot start, the configuration is invalid:\n${problems.join('\n')}`)
    }

    return parsed.data
}
