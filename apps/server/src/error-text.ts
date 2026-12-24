// SPDX-License-Identifier: Apache-2.0
// What may be said of a failure (13 §8). A driver, network or library error can quote a query, its bound
// values or a whole request, so of one only class names and codes of a known shape are written. The text of
// a failure is kept only when Grant wrote it, which its class says: nothing is read from a message.

import { ConnectorError, classNameOf, saidOf } from '@grantgate/connector-sdk'
import { sqliteCode, sqlState } from '@grantgate/db'
import type { LoggerOptions } from 'pino'

/** An error of Grant's own, whose message is fixed or made of values that are safe to keep and to show. */
export class GrantError extends Error {}

/** Node's codes that tell why a connection, a certificate, an address or a file failed. */
const NODE_CODES: ReadonlySet<unknown> = new Set([
    'EADDRNOTAVAIL',
    'EAI_AGAIN',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTDOWN',
    'EHOSTUNREACH',
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'EPIPE',
    'ETIMEDOUT',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    // The X509 certificate error codes of Node's `tls` documentation.
    'CERT_CHAIN_TOO_LONG',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'CERT_REJECTED',
    'CERT_REVOKED',
    'CERT_SIGNATURE_FAILURE',
    'CERT_UNTRUSTED',
    'CRL_HAS_EXPIRED',
    'CRL_NOT_YET_VALID',
    'CRL_SIGNATURE_FAILURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ERROR_IN_CERT_NOT_AFTER_FIELD',
    'ERROR_IN_CERT_NOT_BEFORE_FIELD',
    'ERROR_IN_CRL_LAST_UPDATE_FIELD',
    'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
    'HOSTNAME_MISMATCH',
    'INVALID_CA',
    'INVALID_PURPOSE',
    'OUT_OF_MEM',
    'PATH_LENGTH_EXCEEDED',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
    'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
    'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
    'UNABLE_TO_GET_CRL',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'ERR_INVALID_URL',
    'EACCES',
    'EEXIST',
    'EISDIR',
    'ENOENT',
    'ENOSPC',
    'ENOTDIR',
    'EPERM',
    'EROFS'
])

/** A property of a thrown value, whose getter or proxy may itself throw. */
function read(value: unknown, key: string): unknown {
    try {
        return (value as Record<string, unknown>)[key]
    } catch {
        return undefined
    }
}

const knownCode = (code: unknown) =>
    sqliteCode({ code }) ?? sqlState({ code }) ?? (NODE_CODES.has(code) ? (code as string) : undefined)

/**
 * The first code of a known shape down the causes: Better Auth wraps a query error in one of its own, and a
 * card job that fails for good wraps the failure to record a card, which wraps the driver's.
 */
const codeIn = (error: unknown, depth = 4): string | undefined =>
    depth === 0 ? undefined : (knownCode(read(error, 'code')) ?? codeIn(read(error, 'cause'), depth - 1))

/** All that may be said of a thrown value whoever threw it: class names and a known error code. */
export function errorFields(error: unknown) {
    const cause = read(error, 'cause')

    return { errorName: classNameOf(error), causeName: classNameOf(cause), code: codeIn(error) }
}

/** The text of a failure that Grant wrote, with a connector's hint; undefined for any other. */
export function grantText(error: unknown): string | undefined {
    if (error instanceof ConnectorError) {
        return saidOf(error)
    }

    return error instanceof GrantError ? error.message : undefined
}

/** A failure as it may be logged: errorFields, and the text when it is Grant's. */
export function logFields(error: unknown) {
    const reason = grantText(error)

    return { ...errorFields(error), ...(reason !== undefined && { reason }) }
}

/**
 * For Grant's logger: an error logged as `err` is written as logFields, never whole with its message, stack
 * and cause. Without a message pino would take the error's own as the line's, so one is given.
 */
export const safeErrors: Pick<LoggerOptions, 'serializers' | 'hooks'> = {
    serializers: { err: logFields },
    hooks: {
        logMethod(args, method) {
            const [first, message] = args as unknown[]
            const error = first instanceof Error || (first as { err?: unknown } | undefined)?.err

            method.apply(
                this,
                error && message === undefined ? [first as object, 'an error was logged'] : args
            )
        }
    }
}

/** A fixed sentence for text that is stored or shown, with the known code when there is one. */
export function withCode(sentence: string, error: unknown): string {
    const code = codeIn(error)

    return code ? `${sentence} (code ${code})` : sentence
}
