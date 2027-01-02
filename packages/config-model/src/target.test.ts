// SPDX-License-Identifier: Apache-2.0

import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { cloneJson } from './json.ts'
import { parseConfig } from './parse.ts'
import { targetFault, targetIssues } from './target.ts'
import { holdsUrl } from './url.ts'

const URL_ = 'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k-31&token=t-31'
const encoded = encodeURIComponent(URL_)
const app = (target: unknown) => ({ id: 'team', kind: 'google_chat', target })
const hook = (target: unknown, kind = 'google_chat') => ({ id: 'team', kind, mode: 'webhook', target })

describe('a text that holds a URL', () => {
    it.each([
        URL_,
        'chat.googleapis.com/v1/spaces/AAAA/messages?key=k',
        'https:\\\\chat.googleapis.com\\v1\\spaces',
        'spaces/AAAA/messages&token=t',
        'token=t',
        encoded,
        encoded.toLowerCase(),
        encodeURIComponent(encoded),
        'https%3A//example.com',
        'key%3dk'
    ])('is told: %s', (written) => {
        expect(holdsUrl(written)).toBe(true)
    })

    it.each([
        'spaces/AAAA',
        'spaces/AA_b-2',
        'RELEASE_HOOK_URL',
        '#releases',
        'team@acme.test',
        'C0123456',
        'AbC-dEf_123',
        '100%',
        '%zz',
        'a%2Fb',
        ''
    ])('is not told where there is none: %s', (written) => {
        expect(holdsUrl(written)).toBe(false)
    })

    it('reads a long text that is encoded over and over in no time', () => {
        expect(holdsUrl(`%${'25'.repeat(100_000)}41`)).toBe(false)
    })
})

describe('what a channel may be given as its target', () => {
    it.each([
        ['a URL in app mode', app(URL_), 'url'],
        ['a URL in webhook mode', hook(URL_), 'url'],
        ['an encoded URL', app(encoded), 'url'],
        ['a URL of another kind', { kind: 'slack', target: URL_ }, 'url'],
        ['a URL of an email channel', { kind: 'email', target: URL_ }, 'url'],
        ['a token alone, for a webhook', hook('AbC-dEf_123'), 'secret'],
        ['a space, for a webhook', hook('spaces/AAAA'), 'secret'],
        ['a lower case name', hook('release_hook'), 'secret'],
        ['a URL with blanks around it', app(`  ${URL_}  `), 'url'],
        ['a webhook channel of another kind', { kind: 'webhook', target: 'abc' }, 'secret'],
        ['a token alone, for a Google Chat app', app('AbC-dEf_123'), 'space'],
        ['a secret’s name, for a Google Chat app', app('RELEASE_HOOK'), 'space'],
        ['a mode nobody knows is an app’s', { ...app('abc'), mode: 7 }, 'space']
    ])('is not %s', (_, channel, fault) => {
        expect(targetFault(channel)).toBe(fault)
    })

    it.each([
        ['a space', app('spaces/AAAA')],
        ['a secret’s name', hook('RELEASE_HOOK')],
        ['a space with a blank after it', app('spaces/AAAA ')],
        ['a secret’s name with blanks around it', hook(' RELEASE_HOOK_URL\n')],
        ['nothing yet', app('')],
        ['blank', hook('  ')],
        ['not text', app(7)],
        ['no target', { kind: 'google_chat' }],
        ['a value an import fills', app('${CHAT_SPACE}')],
        ['a name an import fills', hook(' ${HOOK} ')],
        ['a Slack channel id', { kind: 'slack', target: 'C0123456' }],
        ['email addresses', { kind: 'email', mode: 'webhook', target: 'a@acme.test, b@acme.test' }],
        ['not a channel at all', 'releases']
    ])('is %s', (_, channel) => {
        expect(targetFault(channel)).toBeUndefined()
    })
})

describe('the targets of a document', () => {
    const document = (...targets: Array<[id: string, channel: object]>) => ({
        channels: targets.map(([id, channel]) => ({ ...channel, id }))
    })
    const mixed = document(['one', app(URL_)], ['two', app('abc')], ['three', hook('abc')], ['four', app('')])

    it('are told of at their places: a URL refused, a wrong shape warned of', () => {
        const found = targetIssues(mixed)

        expect(found.map(({ code, severity, path }) => [code, severity, path])).toEqual([
            ['CFG-611', 'error', 'channels[one].target'],
            ['CFG-721', 'warning', 'channels[two].target'],
            ['CFG-721', 'warning', 'channels[three].target']
        ])
        expect(found[0]?.pointer).toEqual(['channels', 0, 'target'])
        expect(found.flatMap((issue) => untold({ ...issue, hint: issue.message }))).toEqual([])
        expect(JSON.stringify(found)).not.toMatch(/k-31|t-31|abc/)
    })

    it('are all refused where something is newly written', () => {
        const found = targetIssues(mixed, { refuse: true })

        expect(found.map(({ code, severity, words }) => [code, severity, words])).toEqual([
            ['CFG-611', 'error', { id: 'CFG-611.url' }],
            ['CFG-611', 'error', { id: 'CFG-611.space' }],
            ['CFG-611', 'error', { id: 'CFG-611.secret' }]
        ])
    })

    it('stand where an earlier document has the same on the channel of the same id', () => {
        const standing = [undefined, document(['one', app(URL_)]), document(['three', app('abc')])]

        expect(targetIssues(mixed, { refuse: true, standing }).map(({ path }) => path)).toEqual([
            'channels[two].target'
        ])
    })

    it.each([
        ['moved to another channel', ['other', app(URL_)]],
        ['changed', ['one', app(`${URL_}0`)]]
    ] as const)('do not stand once %s', (_, earlier) => {
        const standing = [document([earlier[0], earlier[1]])]

        expect(targetIssues(document(['one', app(URL_)]), { standing })).toHaveLength(1)
    })

    it.each([null, 7, 'x', [], {}, { channels: 'x' }, { channels: [null, 7, 'x'] }])(
        'are none in a document of another shape: %j',
        (other) => {
            expect(targetIssues(other, { standing: [other] })).toEqual([])
        }
    )

    it('are told of a hundred at most', () => {
        const many = { channels: Array.from({ length: 300 }, () => app(URL_)) }

        expect(targetIssues(many)).toHaveLength(100)
    })

    // A published revision that has such a target goes on being read, or every run and card would stop.
    it('are no part of reading a configuration', () => {
        const { config, issues } = parseConfig({
            schemaVersion: 1,
            project: { slug: 'web', name: 'Web' },
            environments: [{ id: 'production', name: 'Production' }],
            releaseTypes: [
                {
                    id: 'web',
                    name: 'Web',
                    detection: { sources: [{ kind: 'api' }] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ],
            channels: [
                { id: 'one', kind: 'google_chat', target: URL_ },
                { id: 'two', kind: 'google_chat', mode: 'webhook', target: 'abc' }
            ]
        })

        expect(issues.filter(({ severity }) => severity === 'error')).toEqual([])
        expect(config?.channels.map(({ target }) => target)).toEqual([URL_, 'abc'])
    })
})

describe('the targets of a draft written by hand', () => {
    it.each([
        ['a list that holds a URL', [URL_], 'CFG-611.url'],
        ['an object that holds a URL', { url: URL_ }, 'CFG-611.url'],
        ['a number', 7, 'CFG-611.text'],
        ['a list', ['spaces/AAAA'], 'CFG-611.text']
    ])('refuses %s where a target is newly written', (_, target, id) => {
        const draft = { channels: [{ id: 'team', kind: 'google_chat', target }] }
        const [issue, ...more] = targetIssues(draft, { refuse: true })

        expect(issue).toMatchObject({ code: 'CFG-611', path: 'channels[team].target', words: { id } })
        expect(more).toEqual([])
        expect(JSON.stringify(issue)).not.toContain('k-31')
        expect(targetIssues(draft)).toEqual([])
        expect(targetIssues(draft, { refuse: true, standing: [cloneJson(draft)] })).toEqual([])
    })

    it('takes a target of null as none yet', () => {
        const draft = { channels: [{ id: 'team', kind: 'google_chat', target: null }] }

        expect(targetIssues(draft, { refuse: true })).toEqual([])
    })

    it.each([
        ['a Google Chat app', { kind: 'google_chat' }, 'CFG-611.url'],
        ['a Google Chat webhook', { kind: 'google_chat', mode: 'webhook' }, 'CFG-611.url_webhook'],
        ['a webhook channel', { kind: 'webhook' }, 'CFG-611.url_webhook'],
        ['a Slack channel by webhook', { kind: 'slack', mode: 'webhook' }, 'CFG-611.url_webhook'],
        ['a Slack channel', { kind: 'slack' }, 'CFG-611.url_other'],
        ['an email channel', { kind: 'email' }, 'CFG-611.url_other'],
        ['no kind', {}, 'CFG-611.url_other']
    ])('says in place of a URL what fits %s', (_, channel, id) => {
        for (const target of [URL_, [URL_]]) {
            const [issue] = targetIssues({ channels: [{ id: 'c', ...channel, target }] }, { refuse: true })

            expect(issue?.words).toMatchObject({ id })
            if (id !== 'CFG-611.url') expect(issue?.message).not.toContain('space')
        }
    })

    it('reads channels written as an object by their values', () => {
        const draft = { channels: { team: app(URL_), [URL_]: app('abc'), good: app('spaces/AAAA') } }

        expect(targetIssues(draft, { refuse: true }).map(({ path, pointer }) => [path, pointer])).toEqual([
            ['channels.team.target', ['channels', 'team', 'target']],
            ['channels[1].target', ['channels', 1, 'target']]
        ])
        expect(targetIssues(draft, { refuse: true, standing: [cloneJson(draft)] })).toEqual([])
    })

    it('tells a channel whose id holds a URL by its place', () => {
        const draft = { channels: [{ ...app(URL_), id: URL_ }] }
        const [issue] = targetIssues(draft)

        expect(issue?.path).toBe('channels[0].target')
        expect(JSON.stringify(issue)).not.toContain('k-31')
    })
})
