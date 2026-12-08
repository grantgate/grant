// SPDX-License-Identifier: Apache-2.0
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { EXAMPLES, minimal } from './examples.fixtures.ts'
import { createMigrator, MIGRATIONS, migrate } from './migrate.ts'
import { parseConfig } from './parse.ts'
import { SCHEMA_VERSION } from './schema.ts'

/** Property tests run hundreds of cases; a busy CI runner needs more than the default 5 s. */
const PROPERTY_TIMEOUT = 30_000

// Two made-up steps prove the chain: v1 → v2 renames a field, v2 → v3 changes a field's meaning.
const steps = {
    1: (doc: Record<string, any>) => {
        const { project, ...rest } = doc
        return { ...rest, app: project }
    },
    2: (doc: Record<string, any>) => ({
        ...doc,
        app: { ...doc.app, name: String(doc.app.name).toUpperCase() }
    })
}

describe('migrate', () => {
    it('has a step for every version before the current one', () => {
        expect(() => createMigrator(MIGRATIONS, SCHEMA_VERSION)).not.toThrow()
        expect(() => createMigrator({ 1: steps[1] }, 3)).toThrow(/from schemaVersion 2 to 3/)
    })

    it('runs every step from the stored version up to the current one', () => {
        const toV3 = createMigrator(steps, 3)
        expect(toV3({ schemaVersion: 1, project: { name: 'Docs' } })).toEqual({
            document: { schemaVersion: 3, app: { name: 'DOCS' } },
            from: 1
        })
        expect(toV3({ schemaVersion: 2, app: { name: 'Web' } })).toEqual({
            document: { schemaVersion: 3, app: { name: 'WEB' } },
            from: 2
        })
        expect(toV3({ schemaVersion: 3, app: { name: 'Same' } }).document).toEqual({
            schemaVersion: 3,
            app: { name: 'Same' }
        })
    })

    it('never changes the stored document', () => {
        const stored = { schemaVersion: 1, project: { name: 'Docs' } }
        createMigrator(steps, 3)(stored)
        expect(stored).toEqual({ schemaVersion: 1, project: { name: 'Docs' } })
    })

    it('refuses documents from a newer Grant', () => {
        expect(createMigrator(steps, 3)({ schemaVersion: 4 }).issue).toMatchObject({
            code: 'CFG-107',
            params: { version: 4, supported: 3 }
        })
    })

    it('leaves every valid current document valid', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.constantFrom(...Object.values(EXAMPLES)), (doc) => {
                const { document, issue } = migrate(doc)
                expect(issue).toBeUndefined()
                expect(parseConfig(document).issues).toEqual([])
            })
        )
        expect(migrate(minimal).from).toBe(1)
    })
})
