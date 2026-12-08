// SPDX-License-Identifier: Apache-2.0
// IP addresses, CIDR ranges and the addresses SafeFetch never connects to (.plan/13 §7.2). Pure, so the
// same rules run on Node and Workers. Inputs are canonical forms: a WHATWG URL already turns 2130706433,
// 0177.0.0.1 and 0x7f.1 into 127.0.0.1, and resolvers return canonical addresses.

export type Address = { family: 4; bytes: Uint8Array } | { family: 6; bytes: Uint8Array }

export function parseIPv4(text: string): Uint8Array | undefined {
    const parts = text.split('.')

    if (parts.length !== 4) {
        return undefined
    }

    const bytes = new Uint8Array(4)

    for (const [i, part] of parts.entries()) {
        // Canonical decimal only; leading zeros would mean octal to some parsers.
        if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) {
            return undefined
        }

        bytes[i] = Number(part)
    }

    return bytes
}

export function parseIPv6(input: string): Uint8Array | undefined {
    let text = input.startsWith('[') && input.endsWith(']') ? input.slice(1, -1) : input

    // A zone (fe80::1%eth0) names an interface: never a public destination.
    if (text.includes('%') || text.length === 0) {
        return undefined
    }

    const bytes = new Uint8Array(16)
    let tail: Uint8Array | undefined
    const lastColon = text.lastIndexOf(':')

    // Embedded IPv4 in the last 32 bits: ::ffff:1.2.3.4
    if (text.slice(lastColon + 1).includes('.')) {
        tail = parseIPv4(text.slice(lastColon + 1))

        if (!tail) {
            return undefined
        }

        text = `${text.slice(0, lastColon + 1)}0:0`
    }

    const halves = text.split('::')

    if (halves.length > 2) {
        return undefined
    }

    const groups = (part: string) => (part === '' ? [] : part.split(':'))
    const head = groups(halves[0] as string)
    const rest = halves.length === 2 ? groups(halves[1] as string) : []
    const missing = 8 - head.length - rest.length

    if (halves.length === 1 ? head.length !== 8 : missing < 1) {
        return undefined
    }

    const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest]

    for (const [i, group] of all.entries()) {
        if (!/^[0-9a-f]{1,4}$/i.test(group)) {
            return undefined
        }

        const value = Number.parseInt(group, 16)

        bytes[i * 2] = value >> 8
        bytes[i * 2 + 1] = value & 0xff
    }

    if (tail) {
        bytes.set(tail, 12)
    }

    return bytes
}

export function parseAddress(text: string): Address | undefined {
    const v4 = parseIPv4(text)

    if (v4) {
        return { family: 4, bytes: v4 }
    }

    const v6 = parseIPv6(text)

    return v6 ? { family: 6, bytes: v6 } : undefined
}

export function formatAddress(address: Address): string {
    if (address.family === 4) {
        return Array.from(address.bytes).join('.')
    }

    const groups = Array.from({ length: 8 }, (_, i) =>
        (((address.bytes[i * 2] as number) << 8) | (address.bytes[i * 2 + 1] as number)).toString(16)
    )

    return groups.join(':')
}

export interface Cidr {
    family: 4 | 6
    bytes: Uint8Array
    prefix: number
}

export function parseCidr(text: string): Cidr | undefined {
    const [ip, bits, extra] = text.split('/')

    if (extra !== undefined || ip === undefined) {
        return undefined
    }

    const address = parseAddress(ip)

    if (!address) {
        return undefined
    }

    const max = address.family === 4 ? 32 : 128
    const prefix = bits === undefined ? max : /^\d{1,3}$/.test(bits) ? Number(bits) : Number.NaN

    return Number.isInteger(prefix) && prefix >= 0 && prefix <= max ? { ...address, prefix } : undefined
}

export function inCidr(address: Address, cidr: Cidr): boolean {
    if (address.family !== cidr.family) {
        return false
    }

    for (let bit = 0; bit < cidr.prefix; bit++) {
        const mask = 0x80 >> (bit % 8)
        const byte = Math.floor(bit / 8)

        if (((address.bytes[byte] as number) & mask) !== ((cidr.bytes[byte] as number) & mask)) {
            return false
        }
    }

    return true
}

const cidrs = (list: readonly string[]) => list.map((text) => parseCidr(text) as Cidr)

/** Not public internet: private, loopback, link-local, shared, documentation, multicast, reserved. */
const BLOCKED_V4 = cidrs([
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.0.0.0/24',
    '192.0.2.0/24',
    '192.88.99.0/24',
    '192.168.0.0/16',
    '198.18.0.0/15',
    '198.51.100.0/24',
    '203.0.113.0/24',
    '224.0.0.0/4',
    '240.0.0.0/4',
    '255.255.255.255/32'
])

const BLOCKED_V6 = cidrs([
    // ::/128, ::1/128 and the deprecated IPv4-compatible ::a.b.c.d, which some stacks still route.
    '::/96',
    '64:ff9b:1::/48',
    '100::/64',
    '2001::/23',
    '2001:db8::/32',
    'fc00::/7',
    'fe80::/10',
    // Deprecated site-local, still routed by some stacks.
    'fec0::/10',
    'ff00::/8'
])

/** IPv6 ranges that carry an IPv4 address: judged by that address. */
const EMBEDDED_V4: ReadonlyArray<{ cidr: Cidr; at: number }> = [
    { cidr: parseCidr('::ffff:0:0/96') as Cidr, at: 12 },
    // NAT64 well-known prefix.
    { cidr: parseCidr('64:ff9b::/96') as Cidr, at: 12 },
    // 6to4.
    { cidr: parseCidr('2002::/16') as Cidr, at: 2 }
]

/** Cloud metadata services: blocked even when the range they sit in is allowed (13 §7.2). */
const METADATA = ['169.254.169.254', 'fd00:ec2::254', '100.100.100.200'].map(
    (text) => parseAddress(text) as Address
)

export const METADATA_HOSTNAMES = ['metadata.google.internal', 'metadata', 'instance-data']

/** The IPv4 address an IPv6 address stands for, when it carries one. */
export function embeddedIPv4(address: Address): Address | undefined {
    if (address.family !== 6) {
        return undefined
    }

    const match = EMBEDDED_V4.find(({ cidr }) => inCidr(address, cidr))

    return match ? { family: 4, bytes: address.bytes.slice(match.at, match.at + 4) } : undefined
}

const sameAddress = (a: Address, b: Address) =>
    a.family === b.family && a.bytes.every((byte, i) => byte === b.bytes[i])

export type AddressVerdict = 'public' | 'private' | 'metadata'

/** `private` may be opted into with GRANT_EGRESS_ALLOW_PRIVATE; `metadata` never. */
export function classifyAddress(address: Address): AddressVerdict {
    const effective = embeddedIPv4(address) ?? address

    if (METADATA.some((metadata) => sameAddress(metadata, effective))) {
        return 'metadata'
    }

    const ranges = effective.family === 4 ? BLOCKED_V4 : BLOCKED_V6

    return ranges.some((range) => inCidr(effective, range)) ? 'private' : 'public'
}
