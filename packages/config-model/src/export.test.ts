// SPDX-License-Identifier: Apache-2.0
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { minimal } from './examples.fixtures.ts'
import * as exports from './export.ts'
import { findPlaceholders, isNewerVersion, placeholderSlot } from './export.ts'
import { cloneJson } from './json.ts'
import { parseConfig } from './parse.ts'
import type { OrgConnection } from './references.ts'

/** Every finding any of these tests is given is named, and told nothing its English does not say. */
function told<Answer extends { issues: { words?: unknown }[] }>(answer: Answer) {
    expect(answer.issues.flatMap((issue) => untold(issue as Parameters<typeof untold>[0]))).toEqual([])

    return answer
}
const readExport: typeof exports.readExport = (...args) => told(exports.readExport(...args))
const bindExport: typeof exports.bindExport = (...args) => told(exports.bindExport(...args))

const envelope = (overrides: Record<string, unknown> = {}, document: unknown = minimal) => ({
    kind: 'grant.project',
    exportVersion: 1,
    grantVersion: '0.1.0',
    placeholders: {
        CONNECTION_GITHUB: { type: 'connection', capability: 'executor', connectorKind: 'github' }
    },
    document,
    ...overrides
})

const codes = (issues: { code: string; path: string }[]) =>
    issues.map((issue) => `${issue.code} ${issue.path}`)

/** The minimal example with value placeholders in every place 03 §21.2 allows them. */
function templated() {
    const document = cloneJson(minimal) as Record<string, any>

    document.sources[0].repo = '${REPO}'
    document.channels = [
        { id: 'releases', kind: 'google_chat', connection: '${CONNECTION_CHAT}', target: '${RELEASE_SPACE}' }
    ]
    document.variables = [{ key: 'REGION', value: '${REGION}' }]
    document.actions[0].guards = { run: { roles: ['deployer'], users: ['${RUNNERS}', 'lead@acme.test'] } }
    return envelope(
        {
            placeholders: {
                CONNECTION_GITHUB: { type: 'connection', connectorKind: 'github' },
                CONNECTION_CHAT: { type: 'connection', capability: 'notifier' },
                REPO: { type: 'value', example: 'acme/app', pattern: '^(a+)+$' },
                RELEASE_SPACE: { type: 'value', description: 'Chat space' },
                REGION: { type: 'value', options: ['eu', 'us'], default: 'eu' },
                RUNNERS: { type: 'value', format: 'email', multiple: true, optional: true }
            }
        },
        document
    )
}

describe('placeholders', () => {
    it('stand only in the fields 03 §21.2 allows', () => {
        expect(placeholderSlot(['actions', 0, 'executor', 'connection'], {})).toBe('connection')
        expect(placeholderSlot(['channels', 1, 'target'], {})).toBe('channel_target')
        expect(placeholderSlot(['actions', 2, 'guards', 'approve', 'users', 3], {})).toBe('user')
        expect(placeholderSlot(['variables', 0, 'value'], {})).toBe('variable')
        expect(placeholderSlot(['sources', 0, 'repo'], {})).toBe('repo')
        expect(placeholderSlot(['environments', 0, 'health', 'connection'], {})).toBe('connection')
        expect(placeholderSlot(['actions', 1, 'inputs', 0, 'options', 'remote', 'connection'], {})).toBe(
            'connection'
        )

        // A workflow action's `config.repo` is a repository; any other executor's is a free-form key.
        const workflows = {
            actions: [
                { executor: { kind: 'github.workflow_dispatch' } },
                { executor: { kind: 'http.request' } }
            ]
        }
        expect(placeholderSlot(['actions', 0, 'executor', 'config', 'repo'], workflows)).toBe('repo')
        expect(placeholderSlot(['actions', 1, 'executor', 'config', 'repo'], workflows)).toBeNull()
        expect(placeholderSlot(['actions', 0, 'executor', 'config', 'repo'], {})).toBeNull()

        for (const pointer of [
            ['actions', 0, 'label'],
            ['actions', 0, 'id'],
            ['actions', 0, 'availability', 'visibleWhen'],
            ['actions', 0, 'mapping', 'tag'],
            ['channels', 0, 'target', 'x'],
            ['actions', 0, 'guards', 'run', 'users'],
            ['actions', 0, 'mapping', 'run', 'users', 0],
            // A key of a free-form record is no slot, whatever its name.
            ['actions', 0, 'mapping', 'connection'],
            ['actions', 0, 'executor', 'config', 'connection'],
            ['actions', 0, 'guards', 'other', 'users', 0]
        ]) {
            expect(placeholderSlot(pointer, {})).toBeNull()
        }
    })

    it('are found as whole strings only, in document order', () => {
        expect(
            findPlaceholders({ a: '${A}', b: ['x', '${B}'], c: 'not ${C}', d: { e: '${lower}' } }).map(
                (use) => use.name
            )
        ).toEqual(['A', 'B'])
    })
})

describe('readExport', () => {
    it('reads a sound export, with where each placeholder is used', () => {
        const read = readExport(templated())

        expect(read.issues).toEqual([])
        expect(read.parsed?.config?.project.slug).toBe('docs-site')
        expect(read.placeholders.find((each) => each.name === 'CONNECTION_GITHUB')?.uses).toEqual([
            'document.sources[repo].connection',
            'document.actions[deploy].executor.connection'
        ])
        expect(read.placeholders.find((each) => each.name === 'RUNNERS')?.uses).toEqual([
            'document.actions[deploy].guards.run.users[0]'
        ])
    })

    it.each([
        ['default', { default: 'https://hooks.acme.test/x?token=t-31' }],
        ['example', { example: 'https://hooks.acme.test/x?token=t-31' }],
        ['options', { options: ['spaces/AAAA', 'token=t-31'], default: 'spaces/BBBB' }]
    ])('refuses a URL in the %s of what fills a channel’s target, and shows it nowhere', (_, held) => {
        const export_ = templated() as Record<string, any>
        export_.placeholders.RELEASE_SPACE = { type: 'value', description: 'Chat space', ...held }

        const read = readExport(export_)

        expect(codes(read.issues)).toEqual(['CFG-611 placeholders.RELEASE_SPACE'])
        expect(JSON.stringify([read.issues, read.placeholders])).not.toContain('t-31')
        expect(bindExport(read, {}).issues).toMatchObject([{ code: 'CFG-611' }])
    })

    it('leaves a URL that fills anything else as it is', () => {
        const export_ = templated() as Record<string, any>
        export_.placeholders.REGION = { type: 'value', default: 'https://acme.test/?region=ap' }

        const read = readExport(export_)

        expect(read.issues).toEqual([])
        expect(read.placeholders.find((each) => each.name === 'REGION')?.declaration).toMatchObject({
            default: 'https://acme.test/?region=ap'
        })
    })

    // A header's name may be a token pasted where it belongs, and an import's check is shown and passed on.
    it('names no header a placeholder stands in', () => {
        const document = cloneJson(minimal) as Record<string, any>
        document.actions[0].executor.config.headers = { 'sk-acme-0123456789': '${KEY}' }
        const placeholders = { ...envelope().placeholders, KEY: { type: 'value' } }

        const read = readExport(envelope({ placeholders }, document))

        expect(read.placeholders.find((each) => each.name === 'KEY')?.uses).toEqual([
            'document.actions[deploy].executor.config.headers'
        ])
        expect(read.issues).toEqual([
            expect.objectContaining({
                code: 'CFG-605',
                path: 'document.actions[deploy].executor.config.headers',
                pointer: ['document', 'actions', 0, 'executor', 'config', 'headers'],
                message: expect.stringMatching(
                    /^Header 1 of headers \(a name of 18 characters\): Placeholder `KEY`/
                )
            })
        ])
    })

    it('refuses what is not an envelope, or one from a newer Grant', () => {
        expect(codes(readExport([]).issues)).toEqual(['CFG-100 '])
        expect(codes(readExport(envelope({ kind: 'grant.other' })).issues)).toEqual(['CFG-106 kind'])
        expect(codes(readExport(envelope({ extra: 1 })).issues)).toEqual(['CFG-101 extra'])
        expect(codes(readExport(envelope({ exportVersion: 2 })).issues)).toEqual(['CFG-107 exportVersion'])
        expect(
            codes(readExport(envelope({ grantVersion: '0.2.0' }), { grantVersion: '0.1.9' }).issues)
        ).toEqual(['CFG-107 grantVersion'])
        // A development build refuses none; an equal or older one is fine.
        expect(readExport(envelope({ grantVersion: '9.0.0' }), { grantVersion: '0.0.0' }).issues).toEqual([])
        expect(readExport(envelope({ grantVersion: '9.0.0' }), { grantVersion: '0.0.0-dev' }).issues).toEqual(
            []
        )
        expect(readExport(envelope({ grantVersion: '0.1.0' }), { grantVersion: '0.1.0' }).issues).toEqual([])
        expect(codes(readExport(envelope({ placeholders: { lower: { type: 'value' } } })).issues)[0]).toMatch(
            /^CFG-104 placeholders/
        )
    })

    it('reports the document’s own issues under `document`', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.actions[0].label = 'x'.repeat(61)
        expect(codes(readExport(envelope({}, document)).issues)).toEqual([
            'CFG-113 document.actions[deploy].label'
        ])
    })

    it('refuses placeholders out of place, undeclared, or of the wrong type, and warns of unused ones', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.actions[0].label = '${LABEL}'
        document.sources[0].repo = '${REPO}'
        document.variables = [
            { key: 'A', value: '${CONNECTION_GITHUB}' },
            { key: 'B', value: '${MANY}' }
        ]
        const read = readExport(
            envelope(
                {
                    placeholders: {
                        CONNECTION_GITHUB: { type: 'connection' },
                        LABEL: { type: 'value' },
                        MANY: { type: 'value', multiple: true },
                        UNUSED: { type: 'value' }
                    }
                },
                document
            )
        )

        expect(codes(read.issues)).toEqual([
            'CFG-606 document.sources[repo].repo',
            'CFG-605 document.actions[deploy].label',
            'CFG-607 document.variables[A].value',
            'CFG-607 document.variables[B].value',
            'CFG-706 placeholders.UNUSED'
        ])
        expect(read.issues.find((issue) => issue.code === 'CFG-706')?.severity).toBe('warning')
        // Each says which way it is wrong, and of which type the placeholder is.
        expect(read.issues.filter((issue) => issue.code === 'CFG-607').map((issue) => issue.words)).toEqual([
            { id: 'CFG-607.type', params: { name: 'CONNECTION_GITHUB', type: 'connection' } },
            { id: 'CFG-607.several', params: { name: 'MANY' } }
        ])
    })

    it('takes an email or a placeholder for a guard’s users, and says which when neither', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.actions[0].guards = { run: { users: ['Lead@Acme.test', 'nope'] } }
        const read = readExport(envelope({}, document))

        expect(read.issues).toMatchObject([
            {
                code: 'CFG-103',
                path: 'document.actions[deploy].guards.run.users[1]',
                message: 'Expected an email address'
            }
        ])
        document.actions[0].guards.run.users = ['Lead@Acme.test']
        expect(readExport(envelope({}, document)).parsed?.config?.actions[0]?.guards.run.users).toEqual([
            'lead@acme.test'
        ])
    })

    it('says how to fix a bad version or placeholder name, and refuses a newer format by its version', () => {
        const read = readExport(
            envelope({ grantVersion: 'abc', placeholders: { 'bad-name': { type: 'value' } } })
        )

        expect(read.issues).toMatchObject([
            { code: 'CFG-103', path: 'grantVersion', message: 'Expected a version such as 0.1.0' },
            {
                code: 'CFG-104',
                path: 'placeholders.bad-name',
                message: expect.stringContaining('such as REPO')
            }
        ])
        expect(codes(readExport(envelope({ exportVersion: 2, connections: [] })).issues)).toEqual([
            'CFG-107 exportVersion'
        ])
        expect(
            codes(
                readExport(envelope({ grantVersion: '9.0.0', connections: [] }), { grantVersion: '0.1.0' })
                    .issues
            )
        ).toEqual(['CFG-107 grantVersion'])
    })

    it('does not walk a document too large or too deep to import', () => {
        let deep: unknown = '${A}'

        for (let level = 0; level < 200_000; level++) {
            deep = [deep]
        }
        const nested = readExport(envelope({}, { ...(minimal as object), deep }))
        const many = readExport(envelope({}, { ...(minimal as object), many: Array(60_000).fill('${A}') }))
        expect(nested.issues.map((issue) => issue.code)).toEqual(['CFG-407'])
        expect(nested.issues[0]?.path).toMatch(/^document\.deep\[0\]/)
        expect(codes(many.issues)).toEqual(['CFG-407 document'])
        expect(findPlaceholders({ a: deep })).toEqual([])

        // Wide rather than deep: the walk stops once the document is surely too large.
        let wide: unknown = Array(1_900_000).fill(0)

        for (let level = 0; level < 30; level++) {
            wide = { a: wide }
        }
        expect(codes(readExport(envelope({}, { ...(minimal as object), wrap: wide })).issues)).toEqual([
            'CFG-407 document'
        ])

        // What is under a reserved key counts towards the size too, and is never scanned for placeholders.
        const hidden = JSON.parse(`{"__proto__": [${Array(60_000).fill('"${A}"').join(',')}]}`)
        expect(codes(readExport(envelope({}, hidden)).issues)).toEqual(['CFG-407 document'])
        const small = readExport(
            envelope({}, JSON.parse(JSON.stringify(minimal).replace('{', '{"__proto__": ["${A}"],')))
        )
        expect(codes(small.issues)).toEqual(['CFG-114 document.__proto__'])
        expect(small.placeholders[0]?.uses).toEqual([])

        // Too large is said first, before anything else a walk to its end would find.
        const forbidden = JSON.parse(`{"big": [${Array(300_000).fill('0').join(',')}], "__proto__": 1}`)
        expect(codes(parseConfig(forbidden).issues)).toEqual(['CFG-407 '])
    })

    it('lists at most 100 placeholder issues', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.actions[0].mapping = Object.fromEntries(
            Array.from({ length: 150 }, (_, at) => [`k${at}`, '${A}'])
        )
        const issues = readExport(envelope({}, document)).issues

        expect(issues.filter((issue) => issue.code === 'CFG-605')).toHaveLength(100)
    })

    it('finds a placeholder with spaces around it, as the field reads it', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.sources[0].repo = ' ${REPO} '
        const read = readExport(
            envelope(
                { placeholders: { CONNECTION_GITHUB: { type: 'connection' }, REPO: { type: 'value' } } },
                document
            )
        )

        expect(read.issues).toEqual([])
        expect((bindExport(read, { REPO: 'acme/app' }).document as Record<string, any>).sources[0].repo).toBe(
            'acme/app'
        )
    })

    it('refuses declarations that could not fill their place', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.variables = [
            { key: 'A', value: '${SKIPPABLE}' },
            { key: 'B', value: '${PICK}' },
            { key: 'C', value: '${NESTED}' }
        ]
        const read = readExport(
            envelope(
                {
                    placeholders: {
                        CONNECTION_GITHUB: { type: 'connection' },
                        SKIPPABLE: { type: 'value', optional: true },
                        PICK: { type: 'value', options: ['a', 'b'], default: 'zzz' },
                        NESTED: { type: 'value', default: '${OTHER}' }
                    }
                },
                document
            )
        )

        expect(codes(read.issues)).toEqual([
            'CFG-607 document.variables[A].value',
            'CFG-608 placeholders.PICK.default',
            'CFG-608 placeholders.NESTED.default'
        ])
        // That it is the default that is wrong, and then why.
        expect(read.issues[1]?.words).toEqual({
            message: [
                { id: 'CFG-608.default' },
                { id: 'CFG-608.option', params: { name: 'PICK', options: ['`a`', '`b`'] } }
            ]
        })
    })

    it('refuses a huge envelope before reading it item by item, and lists at most 100 of its issues', () => {
        // Some 300 KB, over twice the limit: enough to tell, and quick to build on a slow runner.
        const placeholders = Object.fromEntries(Array.from({ length: 30_000 }, (_, at) => [`A${at}`, 0]))
        // Refused as too large, not with 30,000 issues from reading each one.
        expect(codes(readExport(envelope({ placeholders })).issues)).toEqual(['CFG-407 '])

        // Within the size, every wrong item is an issue: only the first 100 are told.
        const many = Object.fromEntries(Array.from({ length: 300 }, (_, at) => [`A${at}`, 0]))
        expect(readExport(envelope({ placeholders: many })).issues.length).toBeLessThanOrEqual(100)
    })

    it('refuses a reserved key anywhere outside the document, before zod builds an object from it', () => {
        const placeholders = JSON.parse('{"__proto__": {"type": "value", "default": "x"}}')
        expect(codes(readExport(envelope({ placeholders })).issues)).toEqual([
            'CFG-114 placeholders.__proto__'
        ])

        const docs = JSON.parse('{"setup": {"constructor": "x"}}')
        expect(readExport(envelope({ docs })).issues).toMatchObject([
            {
                code: 'CFG-114',
                pointer: ['docs', 'setup', 'constructor'],
                message: 'Reserved key `constructor`'
            }
        ])
    })

    it('takes placeholder names up to 64 characters, so each can be bound', () => {
        const name = `A${'B'.repeat(64)}`

        expect(codes(readExport(envelope({ placeholders: { [name]: { type: 'value' } } })).issues)).toEqual([
            `CFG-104 placeholders.${name}`
        ])
    })

    it('asks a template for its metadata, and a newer export for a newer Grant', () => {
        expect(readExport(envelope({ kind: 'grant.template' })).issues).toMatchObject([
            {
                code: 'CFG-102',
                path: 'metadata',
                message: expect.stringContaining('id, name, version and description')
            }
        ])
        expect(readExport(envelope({ exportVersion: 2 })).issues[0]?.message).toContain(
            'upgrade Grant to import it'
        )
    })

    it('compares versions by major, minor and patch', () => {
        expect(isNewerVersion('0.10.0', '0.9.9')).toBe(true)
        expect(isNewerVersion('1.0.0-rc.1', '1.0.0')).toBe(false)
        expect(isNewerVersion('0.1.0', '0.1.1')).toBe(false)
    })
})

describe('bindExport', () => {
    it('puts each chosen value in place, and leaves connection placeholders for later', () => {
        const bound = bindExport(readExport(templated()), {
            REPO: 'acme/app',
            RELEASE_SPACE: 'spaces/AAAA',
            RUNNERS: ['a@acme.test', 'b@acme.test']
        })
        const document = bound.document as Record<string, any>

        expect(bound.issues).toEqual([])
        expect(document.sources[0].repo).toBe('acme/app')
        expect(document.channels[0]).toEqual({
            id: 'releases',
            kind: 'google_chat',
            connection: '${CONNECTION_CHAT}',
            target: 'spaces/AAAA'
        })
        // A default fills what was not given; several emails replace their one element.
        expect(document.variables[0].value).toBe('eu')
        expect(document.actions[0].guards.run.users).toEqual(['a@acme.test', 'b@acme.test', 'lead@acme.test'])
        expect(document.actions[0].executor.connection).toBe('${CONNECTION_GITHUB}')
        expect(bound.unboundConnections).toEqual(['CONNECTION_GITHUB', 'CONNECTION_CHAT'])
        // The envelope read is left as it was.
        expect((templated().document as Record<string, any>).sources[0].repo).toBe('${REPO}')
    })

    it('removes the list element of a skipped optional placeholder', () => {
        const bound = bindExport(readExport(templated()), { REPO: 'acme/app', RELEASE_SPACE: 'spaces/A' })

        expect((bound.document as Record<string, any>).actions[0].guards.run.users).toEqual([
            'lead@acme.test'
        ])
    })

    it('says which values are missing or wrong, and binds nothing then', () => {
        const read = readExport(templated())

        expect(codes(bindExport(read, { RELEASE_SPACE: 'spaces/A' }).issues)).toEqual([
            'CFG-604 placeholders.REPO'
        ])
        expect(
            codes(
                bindExport(read, {
                    REPO: '${OTHER}',
                    RELEASE_SPACE: 'two\\nlines'.replace('\\n', '\n'),
                    REGION: 'mars',
                    RUNNERS: ['not-an-email'],
                    NOPE: 'x'
                }).issues
            )
        ).toEqual([
            'CFG-606 placeholders',
            'CFG-608 placeholders.REPO',
            'CFG-608 placeholders.RELEASE_SPACE',
            'CFG-608 placeholders.REGION',
            'CFG-608 placeholders.RUNNERS'
        ])
        expect(bindExport(read, { RELEASE_SPACE: 'x' }).document).toBeUndefined()
        expect(codes(bindExport(read, { REPO: ['a/b', 'c/d'], RELEASE_SPACE: 'x' }).issues)).toEqual([
            'CFG-608 placeholders.REPO'
        ])
    })

    it('refuses to leave a single field empty, and binds nothing for a read with errors', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.sources[0].repo = '${REPO}'
        const read = readExport(
            envelope(
                {
                    placeholders: {
                        CONNECTION_GITHUB: { type: 'connection' },
                        REPO: { type: 'value', optional: true, default: 'acme/app' }
                    }
                },
                document
            )
        )

        // A single field cannot be left empty: skipped, it takes the default.
        expect((bindExport(read, { REPO: null }).document as Record<string, any>).sources[0].repo).toBe(
            'acme/app'
        )
        expect((bindExport(read, {}).document as Record<string, any>).sources[0].repo).toBe('acme/app')

        // A placeholder in a rule's CEL: the read refuses it, and binding writes nothing anywhere.
        document.rules = [{ id: 'r', name: 'R', when: '${REPO}', reason: 'x', then: { warn: ['deploy'] } }]
        const unsafe = readExport(
            envelope(
                { placeholders: { CONNECTION_GITHUB: { type: 'connection' }, REPO: { type: 'value' } } },
                document
            )
        )

        expect(bindExport(unsafe, { REPO: 'true || x' })).toEqual({
            unboundConnections: [],
            issues: unsafe.issues.filter((issue) => issue.severity === 'error')
        })
        expect(codes(unsafe.issues)).toContain('CFG-605 document.rules[r].when')
    })

    it('removes an optional user left empty, even with a default; the default only fills one not given', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.actions[0].guards = { run: { users: ['${EXTRA}'] } }
        const read = readExport(
            envelope(
                {
                    placeholders: {
                        CONNECTION_GITHUB: { type: 'connection' },
                        EXTRA: { type: 'value', optional: true, format: 'email', default: 'author@acme.test' }
                    }
                },
                document
            )
        )
        const users = (bindings: Record<string, string | null>) =>
            (bindExport(read, bindings).document as Record<string, any>).actions[0].guards.run.users

        expect(users({ EXTRA: null })).toEqual([])
        expect(users({ EXTRA: '' })).toEqual([])
        expect(users({})).toEqual(['author@acme.test'])
    })

    it('lists only connections the document uses as still to bind', () => {
        const read = readExport(
            envelope({
                placeholders: { CONNECTION_GITHUB: { type: 'connection' }, SPARE: { type: 'connection' } }
            })
        )

        expect(bindExport(read, {}).unboundConnections).toEqual(['CONNECTION_GITHUB'])
    })

    it('reports at most 100 bindings it cannot place', () => {
        const read = readExport(templated())
        const many = Object.fromEntries(Array.from({ length: 500 }, (_, at) => [`X${at}`, null]))

        expect(bindExport(read, many).issues.length).toBeLessThanOrEqual(100)
    })

    it('scans no document that is not an object, and lists only the first places a placeholder is used', () => {
        const array = readExport(
            envelope({ placeholders: { A: { type: 'value' } } }, Array(50_000).fill('${A}'))
        )

        expect(codes(array.issues)).toEqual(['CFG-100 document'])
        expect(array.placeholders).toEqual([])

        // JSON text is no document either: what is bound and stored is an object.
        const text = readExport(envelope({}, JSON.stringify(minimal)))
        expect(text.issues).toMatchObject([
            { code: 'CFG-100', path: 'document', message: expect.stringContaining('must be a JSON object') }
        ])
        expect(bindExport(text, {}).document).toBeUndefined()

        const document = cloneJson(minimal) as Record<string, any>

        document.variables = Array.from({ length: 60 }, (_, at) => ({ key: `V${at}`, value: '${A}' }))
        const read = readExport(
            envelope(
                { placeholders: { CONNECTION_GITHUB: { type: 'connection' }, A: { type: 'value' } } },
                document
            )
        )

        expect(read.placeholders.find((each) => each.name === 'A')?.uses).toHaveLength(20)
    })

    it('asks no value for a placeholder the document never uses', () => {
        const read = readExport(
            envelope({
                placeholders: { CONNECTION_GITHUB: { type: 'connection' }, UNUSED: { type: 'value' } }
            })
        )

        expect(bindExport(read, {}).issues).toEqual([])
    })

    it('refuses a value for a connection placeholder rather than dropping it', () => {
        const read = readExport(templated())

        expect(
            codes(
                bindExport(read, {
                    REPO: 'a/b',
                    RELEASE_SPACE: 'x',
                    CONNECTION_GITHUB: '0193f2c4-0000-7000-8000-00000000c0de'
                }).issues
            )
        ).toEqual(['CFG-608 placeholders.CONNECTION_GITHUB'])
    })

    it("binds a connection placeholder to one of the organization's connections that fits it", () => {
        const read = readExport(templated())
        const GITHUB = '0193f2c4-0000-7000-8000-00000000c0de'
        const CHAT = '0193f2c4-0000-7000-8000-00000000c4a7'
        const connections = new Map([
            [GITHUB, { kind: 'github', capabilities: ['scm', 'executor'], executorKinds: [] }],
            [CHAT, { kind: 'google_chat', capabilities: ['notifier'], executorKinds: [] }]
        ])
        const values = { REPO: 'a/b', RELEASE_SPACE: 'x' }
        const bound = bindExport(
            read,
            { ...values, CONNECTION_GITHUB: ` ${GITHUB.toUpperCase()} ` },
            { connections }
        )
        const document = bound.document as Record<string, any>

        expect(bound.issues).toEqual([])
        expect(document.actions[0].executor.connection).toBe(GITHUB)
        expect(document.channels[0].connection).toBe('${CONNECTION_CHAT}')
        expect(bound.unboundConnections).toEqual(['CONNECTION_CHAT'])

        const refused = (bindings: Record<string, string | string[]>) =>
            bindExport(read, { ...values, ...bindings }, { connections }).issues.map((issue) => issue.message)

        expect(refused({ CONNECTION_GITHUB: CHAT })).toEqual([
            'Placeholder `CONNECTION_GITHUB` needs a github connection, not a google_chat one'
        ])
        expect(refused({ CONNECTION_CHAT: GITHUB })).toEqual([
            'Placeholder `CONNECTION_CHAT` needs a connection that can be used as notifier: a github connection cannot'
        ])
        expect(
            bindExport(read, { ...values, CONNECTION_CHAT: GITHUB }, { connections }).issues[0]?.words
        ).toEqual({
            id: 'CFG-608.capability',
            params: { name: 'CONNECTION_CHAT', use: 'notifier', found: 'github' }
        })
        expect(refused({ CONNECTION_CHAT: 'nope' })).toEqual([
            "Placeholder `CONNECTION_CHAT` needs one of this organization's connections: `nope` is not one"
        ])
        expect(refused({ CONNECTION_CHAT: [CHAT] })).toEqual([
            'Placeholder `CONNECTION_CHAT` takes one connection'
        ])
        // Blank is left out, not refused.
        expect(
            bindExport(read, { ...values, CONNECTION_GITHUB: '  ' }, { connections }).unboundConnections
        ).toEqual(['CONNECTION_GITHUB', 'CONNECTION_CHAT'])

        // A project being created is in no connection's list, so one that has a list cannot be bound.
        for (const projectIds of [[], ['0193f2c4-0000-7000-8000-0000000000aa']]) {
            const limited = new Map<string, OrgConnection>([
                ...connections,
                [GITHUB, { kind: 'github', capabilities: ['executor'], name: 'Hub', projectIds }]
            ])
            expect(
                bindExport(read, { ...values, CONNECTION_GITHUB: GITHUB }, { connections: limited }).issues
            ).toMatchObject([{ code: 'CFG-608', message: expect.stringContaining('`Hub` is for some') }])
        }

        // Another connector that provides a github executor fits a github placeholder.
        const EXPO = '0193f2c4-0000-7000-8000-00000000e790'
        const provider = new Map([
            ...connections,
            [EXPO, { kind: 'expo', capabilities: ['executor'], executorKinds: ['github.workflow_dispatch'] }]
        ])

        expect(
            bindExport(read, { ...values, CONNECTION_GITHUB: EXPO }, { connections: provider }).issues
        ).toEqual([])
        expect(
            bindExport(read, { ...values, CONNECTION_CHAT: CHAT }, { connections }).unboundConnections
        ).toEqual(['CONNECTION_GITHUB'])
    })

    it('binds nothing for an envelope that could not be read', () => {
        const read = readExport({ kind: 'nope' })

        expect(bindExport(read, {})).toEqual({ unboundConnections: [], issues: read.issues })
    })
})
