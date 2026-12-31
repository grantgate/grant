// SPDX-License-Identifier: Apache-2.0
// schemaVersion migration (.plan/03 §20): documents are stored with the version they were written in and
// migrated on read by pure steps m1to2, m2to3, … Old revisions are never rewritten in the database.

import { said } from '@grantgate/words'
import { type ConfigIssue, configIssue } from './issues.ts'
import { cloneJson } from './json.ts'
import { SCHEMA_VERSION } from './schema.ts'

type Json = Record<string, unknown>

/** One step: takes a document at version N and returns it at N + 1. Pure, no I/O. */
export type MigrationStep = (document: Json) => Json

/**
 * Steps by the version they start from: `{ 1: m1to2 }`. Add one only when the meaning of an existing
 * field changes or a field is removed; a new optional field needs no new version.
 */
export const MIGRATIONS: Readonly<Record<number, MigrationStep>> = {}

export interface Migrated {
    document: Json
    from?: number
    issue?: ConfigIssue
}

export function createMigrator(steps: Readonly<Record<number, MigrationStep>>, current: number) {
    for (let version = 1; version < current; version++) {
        if (!steps[version]) {
            throw new Error(`Missing config migration from schemaVersion ${version} to ${version + 1}`)
        }
    }

    return function migrate(raw: Json): Migrated {
        const version = raw.schemaVersion

        if (version === undefined) {
            return {
                document: raw,
                issue: configIssue(
                    raw,
                    'CFG-102',
                    ['schemaVersion'],
                    said('CFG-102.required', { message: 'Missing required field' })
                )
            }
        }

        if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
            return {
                document: raw,
                issue: configIssue(
                    raw,
                    'CFG-103',
                    ['schemaVersion'],
                    said('CFG-103.schema_version', {
                        message: 'schemaVersion must be a whole number of 1 or more'
                    })
                )
            }
        }

        if (version > current) {
            return {
                document: raw,
                from: version,
                issue: configIssue(
                    raw,
                    'CFG-107',
                    ['schemaVersion'],
                    said('CFG-107.schema', {
                        params: { version, supported: current },
                        message: `schemaVersion ${version} is newer than this server supports (${current}); upgrade Grant to read it`
                    }),
                    { version, supported: current }
                )
            }
        }

        let document = cloneJson(raw)

        for (let step = version; step < current; step++) {
            document = (steps[step] as MigrationStep)(document)
            document.schemaVersion = step + 1
        }

        return { document, from: version }
    }
}

export const migrate = createMigrator(MIGRATIONS, SCHEMA_VERSION)
