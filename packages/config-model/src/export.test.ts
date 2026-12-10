// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { minimal } from './examples.fixtures.ts'
import { bindExport, findPlaceholders, isNewerVersion, placeholderSlot, readExport } from './export.ts'
import { cloneJson } from './json.ts'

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
        expect(placeholderSlot(['actions', 0, 'executor', 'connection'])).toBe('connection')
        expect(placeholderSlot(['channels', 1, 'target'])).toBe('channel_target')
        expect(placeholderSlot(['actions', 2, 'guards', 'approve', 'users', 3])).toBe('user')
        expect(placeholderSlot(['variables', 0, 'value'])).toBe('variable')
        expect(placeholderSlot(['sources', 0, 'repo'])).toBe('repo')

        for (const pointer of [
            ['actions', 0, 'label'],
            ['actions', 0, 'id'],
            ['actions', 0, 'availability', 'visibleWhen'],
            ['actions', 0, 'mapping', 'tag'],
            ['channels', 0, 'target', 'x'],
            ['actions', 0, 'guards', 'run', 'users'],
            ['actions', 0, 'mapping', 'run', 'users', 0]
        ]) {
            expect(placeholderSlot(pointer)).toBeNull()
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
            /^CFG-103 placeholders/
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

    it('refuses to skip a single field that has no default', () => {
        const document = cloneJson(minimal) as Record<string, any>

        document.sources[0].repo = '${REPO}'
        const read = readExport(
            envelope(
                {
                    placeholders: {
                        CONNECTION_GITHUB: { type: 'connection' },
                        REPO: { type: 'value', optional: true }
                    }
                },
                document
            )
        )

        expect(codes(bindExport(read, {}).issues)).toEqual(['CFG-604 document.sources[repo].repo'])
    })

    it('binds nothing for an envelope that could not be read', () => {
        const read = readExport({ kind: 'nope' })

        expect(bindExport(read, {})).toEqual({ unboundConnections: [], issues: read.issues })
    })
})
