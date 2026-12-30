// SPDX-License-Identifier: Apache-2.0
// What SafeFetch may reach (.plan/13 §7.1–§7.3): scheme, userinfo, port, the connection's host allowlist,
// GRANT_EGRESS_ALLOW_PRIVATE and the address of every hop. Pure; the transport only connects.

import { joined, said, type Words } from '@grantgate/words'
import { ConnectorError } from '../errors.ts'
import {
    type Address,
    type Cidr,
    classifyAddress,
    embeddedIPv4,
    formatAddress,
    inCidr,
    METADATA_HOSTNAMES,
    parseAddress,
    parseCidr
} from './ip.ts'

export interface PrivateAllowlist {
    cidrs: readonly Cidr[]
    /** Exact, lowercase, without a trailing dot. */
    hostnames: readonly string[]
}

export const NO_PRIVATE_ACCESS: PrivateAllowlist = { cidrs: [], hostnames: [] }

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/

/**
 * Parses GRANT_EGRESS_ALLOW_PRIVATE: comma-separated CIDRs and exact hostnames (D-13.3). Wildcards and
 * "everything" ranges throw, so a server with such a value does not start.
 */
export function parseEgressAllowPrivate(value: string | undefined): PrivateAllowlist {
    const cidrs: Cidr[] = []
    const hostnames: string[] = []

    for (const raw of (value ?? '').split(',')) {
        const entry = raw.trim().toLowerCase()

        if (entry === '') {
            continue
        }

        if (entry.includes('*')) {
            throw new Error(
                `GRANT_EGRESS_ALLOW_PRIVATE: "${entry}" is a wildcard. List exact hostnames and CIDR ranges.`
            )
        }

        const cidr = parseCidr(entry)

        if (cidr) {
            if (cidr.prefix === 0) {
                throw new Error(
                    `GRANT_EGRESS_ALLOW_PRIVATE: "${entry}" allows every address. List the ranges Grant needs.`
                )
            }

            cidrs.push(cidr)
            continue
        }

        const hostname = entry.replace(/\.$/, '')

        if (!HOSTNAME.test(hostname)) {
            throw new Error(
                `GRANT_EGRESS_ALLOW_PRIVATE: "${entry}" is neither a CIDR range (10.20.0.0/16) nor a hostname.`
            )
        }

        hostnames.push(hostname)
    }

    return { cidrs, hostnames }
}

/** For the startup log and the Instance settings page (13 §7.3). */
export function describeAllowlist(list: PrivateAllowlist): string[] {
    return [...list.cidrs.map((cidr) => `${formatAddress(cidr)}/${cidr.prefix}`), ...list.hostnames]
}

export interface EgressPolicy {
    privateAccess: PrivateAllowlist
    /** The connection's own allowlist, as globs (`*.example.com`); empty allows any public host. */
    hostAllowlist?: readonly string[]
}

const blocked = (
    { message, hint, words }: { message: string; hint?: string; words: Words },
    advice?: { hint: string; words: Words }
) => {
    const both = advice ? joined([{ message, words }], [advice]).words : words
    const shown = advice?.hint ?? hint

    return new ConnectorError('egress_blocked', message, {
        retryable: false,
        sentToProvider: 'no',
        ...(shown && { hint: shown }),
        ...(both && { words: both })
    })
}

const PRIVATE_HINT = said('egress.allow_private', {
    hint: 'If Grant must reach this service inside your network, add it to GRANT_EGRESS_ALLOW_PRIVATE (13 §7.3).'
})

const needsHttps = (host: string) =>
    said('egress.needs_https', { params: { host }, message: `${host} must be reached over https.` })

/** Lowercase, without a trailing dot or IPv6 brackets. */
export const normalizeHost = (hostname: string) =>
    hostname
        .toLowerCase()
        .replace(/\.$/, '')
        .replace(/^\[(.*)\]$/, '$1')

function hostMatches(host: string, pattern: string): boolean {
    const glob = pattern.toLowerCase()

    return glob.startsWith('*.')
        ? host.endsWith(glob.slice(1)) && host.length > glob.length - 1
        : host === glob
}

/** Whether a private address is opted in, by range or by the hostname it was resolved for. */
function privateAllowed(address: Address, host: string, list: PrivateAllowlist): boolean {
    const candidates = [address, embeddedIPv4(address)].filter(
        (value): value is Address => value !== undefined
    )

    return (
        list.hostnames.includes(host) ||
        candidates.some((value) => list.cidrs.some((cidr) => inCidr(value, cidr)))
    )
}

export interface CheckedUrl {
    url: URL
    host: string
    /** Set when the host is an IP literal: no DNS needed. */
    literal?: Address
    /** http, or a private destination: every resolved address must be opted in. */
    needsPrivateAccess: boolean
}

const HTTPS_PORTS = new Set(['', '443', '8443'])
const HTTP_PORTS = new Set(['', '80', '8080', '443', '8443'])

/** Steps 1–3 of 13 §7.1, and the address check for IP literals. */
export function checkUrl(
    input: string | URL,
    policy: EgressPolicy,
    options: { resolves?: boolean } = {}
): CheckedUrl {
    let url: URL

    try {
        url = new URL(input)
    } catch {
        throw blocked(said('egress.invalid_url', { message: 'The URL is not valid.' }))
    }

    const host = normalizeHost(url.hostname)
    const literal = parseAddress(host)
    const inPrivateList =
        policy.privateAccess.hostnames.includes(host) ||
        (literal !== undefined && privateAllowed(literal, host, policy.privateAccess))

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        const message = `Grant only makes https requests, not ${url.protocol}.`

        throw blocked(said('egress.not_https', { params: { protocol: url.protocol }, message }))
    }

    // Named first: whatever else is wrong, the real reason is that Grant never calls these.
    if (METADATA_HOSTNAMES.includes(host) || (literal && classifyAddress(literal) === 'metadata')) {
        const message = `${host} is a cloud metadata service, which Grant never calls.`

        throw blocked(said('egress.metadata_service', { params: { host }, message }))
    }

    // http only to destinations an operator opted in (13 §7.1 step 1), by name or by range. A host name in
    // an allowed range is known only after DNS, so where Grant resolves, checkResolved decides; where it
    // cannot (Workers), only listed names and literals can use http.
    if (url.protocol === 'http:' && !inPrivateList && (literal !== undefined || !options.resolves)) {
        throw blocked(needsHttps(host), PRIVATE_HINT)
    }

    if (url.username !== '' || url.password !== '') {
        const message = 'URLs with a user name or password are not allowed. Send credentials as a header.'

        throw blocked(said('egress.userinfo', { message }))
    }

    const allowlisted = (policy.hostAllowlist ?? []).some((pattern) => hostMatches(host, pattern))

    if (policy.hostAllowlist && policy.hostAllowlist.length > 0 && !allowlisted) {
        const message = `${host} is not in this connection's host allowlist.`

        throw blocked(said('egress.not_allowlisted', { params: { host }, message }))
    }

    if (!allowlisted && !(url.protocol === 'https:' ? HTTPS_PORTS : HTTP_PORTS).has(url.port)) {
        throw blocked(
            said('egress.port', {
                params: { port: url.port },
                message: `Port ${url.port} is not allowed.`,
                hint: "Use 443 or 8443, or add the host to the connection's host allowlist."
            })
        )
    }

    if (literal) {
        checkAddress(literal, host, policy)
    }

    return {
        url,
        host,
        ...(literal && { literal }),
        needsPrivateAccess: url.protocol === 'http:'
    }
}

/** Step 5: one address of a destination. Throws egress_blocked; never names a secret. */
export function checkAddress(address: Address, host: string, policy: EgressPolicy): void {
    const verdict = classifyAddress(address)
    const shown = formatAddress(embeddedIPv4(address) ?? address)

    if (verdict === 'metadata') {
        const message = `${host} points at a cloud metadata address (${shown}), which Grant never calls.`

        throw blocked(said('egress.metadata_address', { params: { host, address: shown }, message }))
    }

    if (verdict === 'private' && !privateAllowed(address, host, policy.privateAccess)) {
        const message = `${host} points at a private address (${shown}).`

        throw blocked(
            said('egress.private_address', { params: { host, address: shown }, message }),
            PRIVATE_HINT
        )
    }
}

/**
 * Every address the host resolved to must pass: one bad address rejects the request, so a DNS answer
 * cannot mix a public address with an internal one (13 §7.1 step 5).
 */
export function checkResolved(
    addresses: readonly string[],
    checked: CheckedUrl,
    policy: EgressPolicy
): Address[] {
    if (addresses.length === 0) {
        const { message, words } = said('egress.no_address', {
            params: { host: checked.host },
            message: `${checked.host} did not resolve to any address.`
        })

        throw new ConnectorError('unavailable', message, { retryable: true, sentToProvider: 'no', words })
    }

    const parsed = addresses.map((text) => {
        const address = parseAddress(text)

        if (!address) {
            const message = `${checked.host} resolved to something that is not an IP address.`

            throw blocked(said('egress.not_ip', { params: { host: checked.host }, message }))
        }

        return address
    })

    for (const address of parsed) {
        checkAddress(address, checked.host, policy)

        // An http destination must be opted in by name or range, even when its address is public.
        if (checked.needsPrivateAccess && !privateAllowed(address, checked.host, policy.privateAccess)) {
            throw blocked(needsHttps(checked.host), PRIVATE_HINT)
        }
    }

    return parsed
}
