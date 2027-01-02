// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from './cli.ts'

const document = {
    schemaVersion: 1,
    project: { slug: 'acme', name: 'Acme' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'api',
            name: 'API',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    actions: [
        {
            id: 'review',
            label: 'Review',
            availability: { releaseTypes: ['api'], environments: ['staging'] },
            executor: { kind: 'manual.checklist', config: {} }
        }
    ]
}
const exported = {
    kind: 'grant.project',
    exportVersion: 1,
    grantVersion: '1.2.3',
    placeholders: {},
    document
}
let dir: string
let path: string

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'grant-project-validate-'))
    path = join(dir, 'project file.json')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

async function validate(args = [path]) {
    const out: string[] = []
    const err: string[] = []
    const fetch = vi.fn(async () => {
        throw new Error('offline validation used the network')
    })
    const code = await runCli(
        ['project', 'validate', ...args],
        {},
        {
            out: (line) => out.push(line),
            err: (line) => err.push(line),
            fetch
        },
        '1.2.3'
    )
    expect(fetch).not.toHaveBeenCalled()
    return { code, out: out.join('\n'), err: err.join('\n') }
}

describe('grant project validate', () => {
    const posting = (target: string) => ({
        ...document,
        channels: [
            {
                id: 'team',
                kind: 'google_chat',
                connection: '00000000-0000-7000-8000-000000000001',
                target
            }
        ]
    })

    it.each([
        ['a plain file', posting('https://chat.example.test/hook?token=t-31'), '$'],
        ['an export', { ...exported, document: posting('spaces/A?token=t-31') }, '$.document']
    ])('refuses a URL written as a channel’s target in %s, quoting nothing', async (_, value, root) => {
        await writeFile(path, JSON.stringify(value))

        const result = await validate()

        expect(result).toMatchObject({ code: 1, out: '' })
        expect(result.err).toContain(`error CFG-611 at ${root}.channels[0].target`)
        expect(result.err).not.toContain('t-31')
    })

    it('warns of a target of the wrong shape in a plain file, and refuses it in an export', async () => {
        await writeFile(path, JSON.stringify(posting('AbC-t-31')))
        const plain = await validate()
        await writeFile(path, JSON.stringify({ ...exported, document: posting('AbC-t-31') }))
        const transferred = await validate()

        expect(plain.code).toBe(0)
        expect(plain.err).toContain('warning CFG-721 at $.channels[0].target')
        expect(transferred.code).toBe(1)
        expect(transferred.err).toContain('error CFG-611 at $.document.channels[0].target')
        expect(plain.err + transferred.err).not.toContain('t-31')
    })

    it.each([document, exported])('checks local project files without credentials', async (value) => {
        await writeFile(path, JSON.stringify(value))
        expect(await validate()).toMatchObject({
            code: 0,
            out: expect.stringContaining('passed local schema and reference checks'),
            err: expect.stringContaining('warning CFG-711')
        })
    })

    it('reports an invalid internal reference, rooted inside an export', async () => {
        const invalid = structuredClone(exported)
        const action = invalid.document.actions[0]
        if (!action) throw new Error('test project must have an action')
        action.availability.releaseTypes = ['missing']
        await writeFile(path, JSON.stringify(invalid))
        expect(await validate()).toMatchObject({
            code: 1,
            out: '',
            err: expect.stringContaining('document.actions[0].availability.releaseTypes')
        })
    })

    it('names the field a warning is about, in a plain file and in an export', async () => {
        const repo = { id: 'repo', connection: '00000000-0000-7000-8000-000000000001', kind: 'github' }
        const narrowed = {
            ...document,
            sources: [{ ...repo, repo: 'acme/web' }],
            releaseTypes: [
                {
                    ...document.releaseTypes[0],
                    detection: { sources: [{ kind: 'api', source: 'repo', workflow: 'build.yml' }] },
                    matching: { tagPattern: { value: 'v*' }, paths: ['apps/**'] }
                }
            ]
        }

        for (const [value, root] of [
            [narrowed, '$'],
            [{ ...exported, document: narrowed }, '$.document']
        ] as const) {
            await writeFile(path, JSON.stringify(value))
            const { err } = await validate()

            expect(err).toContain(`warning CFG-716 at ${root}.releaseTypes[0].detection.sources[0].source\n`)
            expect(err).toContain(
                `warning CFG-716 at ${root}.releaseTypes[0].detection.sources[0].workflow\n`
            )
            expect(err).toContain(`warning CFG-715 at ${root}.releaseTypes[0].matching.paths`)
        }
    })

    it.each([
        [
            'a reserved key of a mapping',
            { mapping: { workflow: { constructor: 1 } } },
            {},
            '$.actions[0].mapping.[key].[key]'
        ],
        [
            'the key of a mapping value that is too long',
            { mapping: { workflow: { label: 'x'.repeat(10_001) } } },
            {},
            '$.actions[0].mapping.[key].[key]'
        ],
        [
            'a key inside executor.config',
            { executor: { kind: 'manual.checklist', config: { workflow: { constructor: 1 } } } },
            {},
            '$.actions[0].executor.config.[key].[key]'
        ],
        ['an unknown field', {}, { license: 'MIT' }, '$.project.[key]']
    ])('keeps %s to itself, though it is a word of the schema', async (_, action, project, shown) => {
        const value = {
            ...document,
            project: { ...document.project, ...project },
            actions: [{ ...document.actions[0], ...action }]
        }

        await writeFile(path, JSON.stringify(value))
        const { err } = await validate()

        expect(err).toContain(`at ${shown}`)
        expect(err).not.toMatch(/workflow|license|label|constructor/)
    })

    it('names the config keys that the checks themselves point at', async () => {
        const action = {
            ...document.actions[0],
            executor: { kind: 'manual.checklist', config: { items: [{ id: 'one' }, { id: 'one' }] } }
        }
        await writeFile(path, JSON.stringify({ ...document, actions: [action] }))
        expect((await validate()).err).toContain('error CFG-105 at $.actions[0].executor.config.items[1]')

        const placed = { ...action, executor: { kind: 'manual.checklist', config: { repo: '\u0024{REPO}' } } }
        await writeFile(path, JSON.stringify({ ...exported, document: { ...document, actions: [placed] } }))
        expect((await validate()).err).toContain('at $.document.actions[0].executor.config.repo')
    })

    it('rejects undeclared export placeholders and newer export versions', async () => {
        await writeFile(
            path,
            JSON.stringify({
                ...exported,
                document: { ...document, variables: [{ key: 'TARGET', value: '\u0024{UNDECLARED}' }] }
            })
        )
        expect(await validate()).toMatchObject({ code: 1, err: expect.stringContaining('CFG-606') })
        await writeFile(path, JSON.stringify({ ...exported, exportVersion: 99 }))
        expect(await validate()).toMatchObject({ code: 1, err: expect.stringContaining('CFG-107') })
    })

    it('rejects a JSON string containing a document and recognizes an incomplete export', async () => {
        await writeFile(path, JSON.stringify(JSON.stringify(document)))
        expect(await validate()).toMatchObject({ code: 1, err: expect.stringContaining('CFG-100') })
        const { exportVersion: _, ...incomplete } = exported
        await writeFile(path, JSON.stringify(incomplete))
        expect(await validate()).toMatchObject({
            code: 1,
            err: expect.stringContaining('at $.exportVersion')
        })
    })

    it('does not use the CLI version as the target server version', async () => {
        await writeFile(path, JSON.stringify({ ...exported, grantVersion: '9.0.0' }))
        expect(await validate()).toMatchObject({ code: 0 })
    })

    it('reports an invalid card type by index rather than coercing it to a string', async () => {
        await writeFile(
            path,
            JSON.stringify({
                ...document,
                cards: [{ event: 'release.ready', releaseTypes: [{ toString: null }] }]
            })
        )
        expect(await validate()).toMatchObject({
            code: 1,
            err: expect.stringContaining('cards[0].releaseTypes')
        })
    })

    it('rejects unbound project placeholders but accepts declarations in an export', async () => {
        const withPlaceholder = { ...document, variables: [{ key: 'TARGET', value: '\u0024{TARGET}' }] }
        await writeFile(path, JSON.stringify(withPlaceholder))
        expect(await validate()).toMatchObject({ code: 1, err: expect.stringContaining('CFG-604') })
        await writeFile(
            path,
            JSON.stringify({
                ...exported,
                document: withPlaceholder,
                placeholders: { TARGET: { type: 'value' } }
            })
        )
        expect(await validate()).toMatchObject({ code: 0 })
    })

    it('limits displayed diagnostics and does not repeat oversized identities', async () => {
        await writeFile(
            path,
            JSON.stringify({
                ...document,
                actions: [
                    {
                        ...document.actions[0],
                        id: 'a'.repeat(10_000),
                        availability: { releaseTypes: Array(100).fill(false) }
                    }
                ]
            })
        )
        const invalid = await validate()
        expect(invalid.code).toBe(1)
        expect(invalid.err).toContain('additional diagnostics omitted.')
        expect(invalid.err).not.toContain('a'.repeat(121))
    })

    it('does not echo placeholder default or option values in diagnostics', async () => {
        await writeFile(
            path,
            JSON.stringify({
                ...exported,
                document: { ...document, variables: [{ key: 'TARGET', value: '\u0024{TARGET}' }] },
                placeholders: {
                    TARGET: { type: 'value', options: ['private-option'], default: 'private-default' }
                }
            })
        )
        const result = await validate()
        expect(result).toMatchObject({ code: 1, err: expect.stringContaining('CFG-608') })
        expect(result.err).not.toContain('private-option')
        expect(result.err).not.toContain('private-default')
    })

    it('reports indices instead of repeating raw identifiers', async () => {
        await writeFile(
            path,
            JSON.stringify({
                ...document,
                actions: [
                    {
                        ...document.actions[0],
                        id: 'secret-like-value',
                        availability: { releaseTypes: ['absent'] }
                    }
                ]
            })
        )
        const result = await validate()
        expect(result).toMatchObject({ code: 1, err: expect.stringContaining('$.actions[0]') })
        expect(result.err).not.toContain('secret-like-value')
    })

    it('does not echo invalid JSON or print terminal controls from configuration keys', async () => {
        await writeFile(path, 'not JSON: value-to-not-echo')
        expect(await validate()).toEqual({
            code: 1,
            out: '',
            err: 'error CFG-100 at $: Invalid JSON. Fix the JSON syntax and try again.'
        })
        await writeFile(path, JSON.stringify({ ...document, 'bad\n\x1bkey': true }))
        const invalid = await validate()
        expect(invalid).toMatchObject({ code: 1, out: '', err: expect.stringContaining('CFG-101') })
        expect(invalid.err.split('\n')).toHaveLength(2)
        expect(invalid.err).not.toContain('\x1b')
    })

    it('rejects missing, non-regular, oversized and invalid UTF-8 files', async () => {
        expect(await validate()).toMatchObject({ code: 1, err: expect.stringContaining('Check its path') })
        expect(await validate([dir])).toMatchObject({ code: 1 })
        await writeFile(path, Buffer.alloc(4 * 1024 * 1024 + 1))
        expect(await validate()).toMatchObject({ code: 1, err: expect.stringContaining('4096 KiB') })
        await writeFile(path, Buffer.from([0xff]))
        expect(await validate()).toMatchObject({ code: 1, err: expect.stringContaining('UTF-8') })
    })

    it.each([[], ['one', 'two'], ['--tag', 'v1', 'one']])(
        'reports bad arguments as usage errors',
        async (...args) => {
            expect(await validate(args)).toMatchObject({ code: 2, err: expect.stringContaining('Usage:') })
        }
    )
})
