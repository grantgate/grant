// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { told } from '../told.fixtures.ts'
import { classifyAddress, formatAddress, parseAddress, parseCidr, parseIPv6 } from './ip.ts'
import {
    describeAllowlist,
    type EgressPolicy,
    NO_PRIVATE_ACCESS,
    parseEgressAllowPrivate,
    checkResolved as resolved,
    checkUrl as urlChecked
} from './policy.ts'

const [checkUrl, checkResolved] = [told(urlChecked), told(resolved)]

const open: EgressPolicy = { privateAccess: NO_PRIVATE_ACCESS }

const refused = (url: string, policy: EgressPolicy = open) => {
    try {
        checkUrl(url, policy)
    } catch (error) {
        return error as { code: string; message: string; options: { sentToProvider: string; hint?: string } }
    }

    throw new Error(`expected ${url} to be refused`)
}

describe('IP addresses', () => {
    it('parses canonical IPv4 and IPv6, with embedded IPv4 and brackets', () => {
        expect(formatAddress(parseAddress('10.1.2.3') as never)).toBe('10.1.2.3')
        expect(formatAddress(parseAddress('[::ffff:127.0.0.1]') as never)).toBe('0:0:0:0:0:ffff:7f00:1')
        expect(formatAddress(parseAddress('2001:db8::1') as never)).toBe('2001:db8:0:0:0:0:0:1')
        expect(parseIPv6('1::2::3')).toBeUndefined()
        expect(parseIPv6('fe80::1%eth0')).toBeUndefined()
        expect(parseAddress('010.0.0.1')).toBeUndefined()
        expect(parseAddress('256.0.0.1')).toBeUndefined()
        expect(parseCidr('10.0.0.0/33')).toBeUndefined()
    })

    it.each([
        ['127.0.0.1', 'private'],
        ['10.20.30.40', 'private'],
        ['100.64.0.1', 'private'],
        ['172.31.255.255', 'private'],
        ['192.168.1.1', 'private'],
        ['198.18.0.1', 'private'],
        ['224.0.0.1', 'private'],
        ['255.255.255.255', 'private'],
        ['0.0.0.0', 'private'],
        ['::', 'private'],
        ['::1', 'private'],
        ['::127.0.0.1', 'private'],
        ['::ffff:10.0.0.1', 'private'],
        ['64:ff9b::7f00:1', 'private'],
        ['64:ff9b:1::1', 'private'],
        ['2002:c0a8:101::1', 'private'],
        ['2001:db8::1', 'private'],
        ['fd12::1', 'private'],
        ['fe80::1', 'private'],
        ['fec0::1', 'private'],
        ['ff02::1', 'private'],
        ['169.254.169.254', 'metadata'],
        ['::ffff:169.254.169.254', 'metadata'],
        ['64:ff9b::a9fe:a9fe', 'metadata'],
        ['fd00:ec2::254', 'metadata'],
        ['100.100.100.200', 'metadata'],
        ['8.8.8.8', 'public'],
        ['140.82.112.3', 'public'],
        ['::ffff:8.8.8.8', 'public'],
        ['64:ff9b::808:808', 'public'],
        ['2002:808:808::1', 'public'],
        ['2606:4700:4700::1111', 'public']
    ])('classifies %s as %s', (address, verdict) => {
        expect(classifyAddress(parseAddress(address) as never)).toBe(verdict)
    })
})

describe('GRANT_EGRESS_ALLOW_PRIVATE', () => {
    it('reads CIDRs and exact hostnames', () => {
        const list = parseEgressAllowPrivate(' 10.20.0.0/16, Jenkins.Internal. ,fd00:1::/64,192.168.1.5 ')

        expect(describeAllowlist(list)).toEqual([
            '10.20.0.0/16',
            'fd00:1:0:0:0:0:0:0/64',
            '192.168.1.5/32',
            'jenkins.internal'
        ])
        expect(parseEgressAllowPrivate(undefined)).toEqual(NO_PRIVATE_ACCESS)
    })

    it.each([
        ['*', 'wildcard'],
        ['*.internal', 'wildcard'],
        ['0.0.0.0/0', 'allows every address'],
        ['::/0', 'allows every address'],
        ['10.0.0.0/40', 'neither a CIDR'],
        ['http://jenkins', 'neither a CIDR']
    ])('refuses %s, so the server does not start', (value, message) => {
        expect(() => parseEgressAllowPrivate(value)).toThrow(message)
    })
})

describe('checkUrl', () => {
    it.each([
        ['decimal', 'https://2130706433/'],
        ['octal', 'https://0177.0.0.1/'],
        ['hex', 'https://0x7f.1/'],
        ['IPv6 loopback', 'https://[::1]/'],
        ['IPv4-mapped', 'https://[::ffff:127.0.0.1]/'],
        ['NAT64', 'https://[64:ff9b::7f00:1]/'],
        ['6to4', 'https://[2002:7f00:1::]/']
    ])('refuses a %s loopback literal', (_, url) => {
        expect(refused(url)).toMatchObject({ code: 'egress_blocked', options: { sentToProvider: 'no' } })
    })

    it('allows a public literal and a public host name', () => {
        expect(checkUrl('https://8.8.8.8/x', open).literal).toBeDefined()
        expect(checkUrl('https://api.github.com/', open)).toMatchObject({
            host: 'api.github.com',
            needsPrivateAccess: false
        })
    })

    it.each([
        ['userinfo', 'https://evil@internal.example.com/', 'user name or password'],
        ['an unusual port', 'https://api.example.com:22/', 'Port 22'],
        ['http to a public host', 'http://api.example.com/', 'must be reached over https'],
        ['another scheme', 'ftp://api.example.com/', 'only makes https'],
        ['a metadata host name', 'https://metadata.google.internal./computeMetadata', 'metadata'],
        ['a bare metadata name', 'https://METADATA/', 'metadata'],
        ['a broken URL', 'not a url', 'not valid']
    ])('refuses %s', (_, url, message) => {
        expect(refused(url).message).toContain(message)
    })

    it('blocks metadata even when its range is opted in', () => {
        const policy = { privateAccess: parseEgressAllowPrivate('169.254.0.0/16') }

        expect(refused('http://169.254.169.254/latest', policy).message).toContain('metadata')
        expect(checkUrl('http://169.254.10.10/', policy).needsPrivateAccess).toBe(true)
    })

    it('lets opted-in destinations use private addresses and http', () => {
        const policy = { privateAccess: parseEgressAllowPrivate('10.20.0.0/16,jenkins.internal') }

        expect(checkUrl('http://10.20.1.2:8080/job', policy).literal).toBeDefined()
        expect(checkUrl('http://jenkins.internal/job', policy).needsPrivateAccess).toBe(true)
        expect(refused('https://10.21.0.1/', policy).options.hint).toContain('GRANT_EGRESS_ALLOW_PRIVATE')
    })

    it("applies the connection's host allowlist, which also permits other ports", () => {
        const policy = {
            privateAccess: NO_PRIVATE_ACCESS,
            hostAllowlist: ['*.acme.example', 'ci.example.org']
        }

        expect(checkUrl('https://build.acme.example:9443/', policy).host).toBe('build.acme.example')
        expect(checkUrl('https://ci.example.org/', policy).host).toBe('ci.example.org')
        expect(refused('https://acme.example/', policy).message).toContain('not in this connection')
        expect(refused('https://evil.example/', policy).message).toContain('not in this connection')
    })
})

describe('checkResolved', () => {
    const checked = checkUrl('https://mixed.example.com/', open)

    it('refuses the whole request when any address is private', () => {
        expect(() => checkResolved(['140.82.112.3', '10.0.0.1'], checked, open)).toThrow(
            'private address (10.0.0.1)'
        )
        expect(() => checkResolved(['::ffff:169.254.169.254'], checked, open)).toThrow('metadata')
        expect(checkResolved(['140.82.112.3', '2606:4700::1'], checked, open)).toHaveLength(2)
    })

    it('refuses an empty answer and non-addresses', () => {
        expect(() => checkResolved([], checked, open)).toThrow('did not resolve')
        expect(() => checkResolved(['example.com'], checked, open)).toThrow('not an IP address')
    })

    it('lets an http host name in an allowed range through once DNS shows the address, where Grant resolves', () => {
        const policy = { privateAccess: parseEgressAllowPrivate('10.20.0.0/16') }
        const checked = checkUrl('http://jenkins.corp:8080/job', policy, { resolves: true })

        expect(checkResolved(['10.20.1.5'], checked, policy)).toHaveLength(1)
        expect(() => checkResolved(['10.21.0.1'], checked, policy)).toThrow('private address')
        expect(() => checkResolved(['140.82.112.3'], checked, policy)).toThrow('must be reached over https')
        // Without DNS (Workers) the range cannot be known, so only listed names may use http.
        expect(() => checkUrl('http://jenkins.corp:8080/job', policy)).toThrow('must be reached over https')
    })

    it('requires an http destination to be opted in by name or range even when public', () => {
        const policy = { privateAccess: parseEgressAllowPrivate('jenkins.internal,10.9.0.0/16') }

        expect(
            checkResolved(['10.9.0.5'], checkUrl('http://jenkins.internal/', policy), policy)
        ).toHaveLength(1)
        expect(() =>
            checkResolved(['10.10.0.5'], checkUrl('https://other.internal/', policy), policy)
        ).toThrow('private address')
    })
})
