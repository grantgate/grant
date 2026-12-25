// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { redactSecrets } from './redact.ts'

// Fake credentials are joined at run time, so that the repository holds no token a secret scanner would find.
const fake = (prefix: string, length: number, char = 'A') => prefix + char.repeat(length)
const dashes = '-'.repeat(5)
const begin = (kind = '', tail = '') => `${dashes}BEGIN ${kind}PRIVATE KEY${tail}${dashes}`
const end = (kind = '', tail = '') => `${dashes}END ${kind}PRIVATE KEY${tail}${dashes}`
const header = fake('eyJ', 13)
const jwt = () => [header, fake('eyJ', 20, 'B'), 'c2ln-_'].join('.')
const million = (unit: string) => unit.repeat(Math.ceil(1_000_000 / unit.length))

// The test runs on Node; core's own types stay free of it.
type CpuUsage = { user: number; system: number }
const node = globalThis as unknown as { process: { threadCpuUsage(since?: CpuUsage): CpuUsage } }

/** The CPU time one redaction of `text` takes, in milliseconds: the least of three. */
const cpuMs = (text: string) =>
    Math.min(
        ...[1, 2, 3].map(() => {
            const before = node.process.threadCpuUsage()
            redactSecrets(text)
            const { user, system } = node.process.threadCpuUsage(before)
            return (user + system) / 1000
        })
    )

/** Every prefix with the fewest characters that count as a credential after it. */
const PREFIXES = [
    ['grant-token', 'grant_ci_', 16],
    ['grant-token', 'grant_pat_', 16],
    ['grant-token', 'grant_run_', 16],
    ['grant-token', 'grant_setup_', 16],
    ['webhook-key', 'whsec_', 16],
    ['github-token', 'ghp_', 20],
    ['github-token', 'gho_', 20],
    ['github-token', 'ghu_', 20],
    ['github-token', 'ghs_', 20],
    ['github-token', 'ghr_', 20],
    ['github-token', 'github_pat_', 20],
    ['slack-token', 'xoxb-', 10],
    ['slack-token', 'xoxp-', 10],
    ['slack-token', 'xoxd-', 10],
    ['slack-token', 'xapp-1-A', 8]
] as const

describe('redactSecrets', () => {
    it.each(PREFIXES)('hides a %s starting %s from %i characters on', (type, prefix, min) => {
        expect(redactSecrets(fake(prefix, min))).toBe(`[REDACTED:${type}]`)
        expect(redactSecrets(fake(prefix, 200))).toBe(`[REDACTED:${type}]`)

        const short = fake(prefix, min - 1)
        expect(redactSecrets(short)).toBe(short)
    })

    it.each([
        ['whsec_', 'a1+/='],
        ['xoxb-', '1a-'],
        ['xoxd-', 'a1+/=%_-'],
        ['xapp-1-A01234567-', '1a-']
    ])('takes every character a %s body may hold', (prefix, chars) => {
        expect(redactSecrets(`${prefix}${chars.repeat(8)} done`)).toMatch(/^\[REDACTED:[a-z-]+\] done$/)
    })

    it.each(['=', '"', ':', '/', '@', 'x', '_', 'ก'])('hides a credential directly after %s', (before) => {
        const cases = [
            ['grant-token', fake('grant_run_', 49)],
            ['webhook-key', fake('whsec_', 32)],
            ['github-token', fake('ghp_', 36)],
            ['slack-token', fake('xoxb-', 24)],
            ['jwt', jwt()],
            ['private-key', `${begin()}\nMIIE\n${end()}`]
        ]
        for (const [type, secret] of cases) {
            expect(redactSecrets(`${before}${secret}`)).toBe(`${before}[REDACTED:${type}]`)
        }
    })

    it('hides several credentials of several types and keeps the text between them', () => {
        const text = `run=${fake('grant_run_', 49)} gh: "${fake('ghs_', 36)}", ${fake('xapp-1-', 30)}\n${jwt()} end`

        expect(redactSecrets(text)).toBe(
            'run=[REDACTED:grant-token] gh: "[REDACTED:github-token]", [REDACTED:slack-token]\n[REDACTED:jwt] end'
        )
    })

    // The first body runs on into the next prefix, which must not leave the second secret showing.
    it.each([
        ['two Grant tokens', fake('grant_run_', 20) + fake('grant_ci_', 20, 'B'), 'grant-token'],
        ['two GitHub tokens', fake('ghp_', 20) + fake('ghs_', 20, 'B'), 'github-token'],
        ['a Grant token and a Slack token', fake('grant_pat_', 20) + fake('xoxb-', 20, 'B'), 'grant-token'],
        ['two JWTs', `${jwt()}${jwt()}`, 'jwt'],
        ['a JWT and a Grant token', `${jwt()}${fake('grant_run_', 20)}`, 'jwt'],
        // xoxd takes `/` and `%`, which the token before it does not.
        ['two Slack tokens', `${fake('xoxb-', 20)}${fake('xoxd-', 30, 'B')}/CC%3D`, 'slack-token']
    ])('hides all of %s pasted together', (_case, text, type) => {
        expect(redactSecrets(`<${text}`)).toBe(`<[REDACTED:${type}]`)
    })

    it('gives two credentials that only touch a marker each', () => {
        expect(redactSecrets(`${jwt()}/${fake('ghp_', 20)}`)).toBe('[REDACTED:jwt]/[REDACTED:github-token]')
        expect(redactSecrets(`${fake('ghp_', 20)}-${fake('ghp_', 20)}`)).toBe(
            '[REDACTED:github-token]-[REDACTED:github-token]'
        )
        expect(redactSecrets(`${fake('whsec_', 20)}${begin()}\nMIIE`)).toBe(
            '[REDACTED:webhook-key][REDACTED:private-key]'
        )
    })

    const kinds = ['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED ', 'ED25519 ', 'TSS2 ']

    it.each([...kinds.map((kind) => [kind, ''] as const), ['PGP ', ' BLOCK'] as const])(
        'hides a whole %sPRIVATE KEY%s',
        (kind, tail) => {
            const text = `key:\n${begin(kind, tail)}\nMIIE+/=\r\nabc\n${end(kind, tail)}\nafter`

            expect(redactSecrets(text)).toBe('key:\n[REDACTED:private-key]\nafter')
        }
    )

    it('hides a cut-off key to the end of the text', () => {
        expect(redactSecrets(`log ${begin('RSA ')}\nMIIE\nstill the key 🚀`)).toBe(
            'log [REDACTED:private-key]'
        )
    })

    it('hides a key whose start was cut off, and all the text before its END line', () => {
        expect(redactSecrets(`MIIE+/=\nabc\n${end('RSA ')}\nafter`)).toBe('[REDACTED:private-key]\nafter')
        // After a whole key, only what follows that key.
        expect(redactSecrets(`a ${begin()}k${end()} MIIE ${end()} c`)).toBe(
            'a [REDACTED:private-key][REDACTED:private-key] c'
        )
        // The longer of two that start together names the marker.
        expect(redactSecrets(`${fake('ghp_', 20)}\n${end()}`)).toBe('[REDACTED:private-key]')
    })

    it('keeps an open key open when another BEGIN line follows', () => {
        expect(redactSecrets(`x ${begin()} one ${begin()} two ${end()} y`)).toBe('x [REDACTED:private-key] y')
    })

    it('keeps the text between two keys', () => {
        const key = `${begin()}\nMIIE\n${end()}`

        expect(redactSecrets(`a ${key} b ${key} c`)).toBe(
            'a [REDACTED:private-key] b [REDACTED:private-key] c'
        )
        // The dashes that close one END line can open the next BEGIN line.
        expect(redactSecrets(`${key}${begin().slice(5)}\nsecret`)).toBe('[REDACTED:private-key]')
    })

    it.each([
        ['a signed token', [header, fake('p', 15), 's']],
        ['an encrypted token with no key part', [header, '', fake('i', 15), 'c', 't']],
        ['an encrypted token with a key part', [header, fake('k', 300), fake('i', 15), 'c', 't']]
    ])('hides every part of %s', (_case, parts) => {
        expect(redactSecrets(`<${parts.join('.')}>`)).toBe('<[REDACTED:jwt]>')
    })

    it.each([
        ['a header of 15 characters', [fake('eyJ', 12), fake('p', 16), 's']],
        ['a payload of 15 characters', [header, 'p'.repeat(15), 's']],
        ['an initialisation vector of 15 characters', [header, '', fake('i', 14), 'c', 't']]
    ])('leaves a token with %s', (_case, parts) => {
        const text = parts.join('.')

        expect(redactSecrets(text)).toBe(text)
    })

    it('hides the payload and signature left by a tail that starts inside the header', () => {
        for (const length of [32, 43]) {
            expect(redactSecrets(`GciOiJ9.${header}.${'s'.repeat(length)} ok`)).toBe(
                'GciOiJ9.[REDACTED:jwt] ok'
            )
        }
        const short = `GciOiJ9.${header}.${'s'.repeat(31)} ok`

        expect(redactSecrets(short)).toBe(short)
    })

    it('leaves nothing of the JWT in a GitHub installation token', () => {
        expect(redactSecrets(`ghs_123456_${jwt()} ok`)).toBe('ghs_123456_[REDACTED:jwt] ok')
    })

    it('hides a fine-grained GitHub token whole, also when cut off after its underscore', () => {
        const start = fake('github_pat_', 22)

        for (const token of [`${start}_${'B'.repeat(59)}`, `${start}_BB`, `${start}_`]) {
            expect(redactSecrets(`<${token}>`)).toBe('<[REDACTED:github-token]>')
        }
    })

    it('hides what follows a webhook key in a URL path, since base64 holds `/`', () => {
        expect(redactSecrets(`https://ci.acme.test/${fake('whsec_', 32)}/log?x=1`)).toBe(
            'https://ci.acme.test/[REDACTED:webhook-key]?x=1'
        )
    })

    it.each([
        'surveyJs.min.js',
        'https://monkeyJunction.example.co/x',
        'surveyJavascriptLibrary.production.min',
        'https://nginxapp-production.acme.test/',
        'linuxapp-release-42',
        'https://nginxapp-1-production.acme.test/',
        'github_pat_rotation_reminder_job',
        'whsec_production_signing_key',
        `MIIE\n${dashes}END CERTIFICATE${dashes}\n${dashes}END PUBLIC KEY${dashes}`,
        'grant_run_token and GRANT_CONTEXT',
        'grant_context grant_ci_ grant_run_… grant_session',
        'eyJ, eyJ.eyJ and eyJhbGci.eyJzdWIi are not tokens; neither is a.b.c',
        'eyJ.a.b',
        'commit 52f226997c1d4a0f8b0e6f3a9d2c5b7e1a4f8c03',
        'run 0193d1f2-7a00-7000-8000-0000000000c1',
        'https://github.com/acme/web/actions/runs/123456789?tab=logs#step-4',
        `${dashes}BEGIN CERTIFICATE${dashes}\nMIIE\n${dashes}BEGIN PUBLIC KEY${dashes}`,
        'ปล่อยเวอร์ชัน 1.4.2 แล้ว 🚀👨‍👩‍👧 สำเร็จ'
    ])('leaves %s as it is', (text) => {
        expect(redactSecrets(text)).toBe(text)
    })

    it('does not change the Thai text and emoji around a credential', () => {
        expect(redactSecrets(`ใช้🚀${fake('grant_run_', 49)}🚀แล้ว`)).toBe('ใช้🚀[REDACTED:grant-token]🚀แล้ว')
    })

    it('changes nothing the second time', () => {
        const once = redactSecrets(
            [...PREFIXES.map(([, prefix]) => fake(prefix, 40)), jwt(), `${begin()}\ncut`].join(' ')
        )

        expect(redactSecrets(once)).toBe(once)
    })

    // Each text is also read at an eighth of its length. Linear work takes about eight times as long on the
    // whole text, and work that grows with the square of the length about sixty-four times. CPU time does not
    // count the wait for a busy machine, and the floor covers a CPU clock that moves a few milliseconds at a
    // time.
    it.each([
        ['eyJ repeated', million('eyJ')],
        ['eyJ segments', million('eyJ.')],
        ['headers with one dot each', million(`${header}.`)],
        ['headers with two dots each', million(`${header}..`)],
        ['headers with four dots each', million(`${header}....`)],
        ['headers before one long segment', million(`${header}.${'s'.repeat(32)} `)],
        ['unclosed BEGIN lines', million(begin())],
        ['END lines', million(end())],
        ['BEGIN and END lines in turn', million(begin() + end())],
        ['BEGIN lines without their dashes', million(`${dashes}BEGIN PRIVATE KEY`)],
        ['capitals after BEGIN', `${dashes}BEGIN ${million('A')}`],
        ['key kinds after BEGIN', `${dashes}BEGIN ${million('PRIVATE KEY BLOCK ')}`],
        ['webhook prefixes', million('whsec_')],
        ['fine-grained GitHub prefixes', million('github_pat_')],
        ['Slack prefixes', million('xoxd-')],
        ['Grant prefixes', million('grant_run_')]
    ])('stays linear on a million characters of %s', { timeout: 60_000 }, (_case, text) => {
        const eighth = text.slice(0, text.length / 8)

        expect(cpuMs(text)).toBeLessThan(24 * Math.max(cpuMs(eighth), 10))
    })
})
