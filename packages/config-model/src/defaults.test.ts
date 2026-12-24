// SPDX-License-Identifier: Apache-2.0
// A default belongs to the document it was filled into: nothing done to one parsed document may show in the next.

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { cloneJson, walkJson } from './json.ts'
import { parseConfig } from './parse.ts'
import { projectConfigSchema } from './schema.ts'

type Written = Record<string, unknown>

/** A document with one item in each list that has defaults inside, and only what each item requires. */
const documentWith = (
    written: { environments?: Written[]; releaseType?: Written; action?: Written; rule?: Written } = {}
) => ({
    schemaVersion: 1,
    project: { slug: 'acme', name: 'Acme' },
    environments: written.environments ?? [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production' }
    ],
    releaseTypes: [
        {
            id: 'site',
            name: 'Site',
            detection: {},
            matching: { tagPattern: { value: 'v*' } },
            ...written.releaseType
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['site'] },
            executor: { kind: 'manual.checklist' },
            ...written.action
        }
    ],
    rules: [
        {
            id: 'careful',
            name: 'Careful',
            when: 'true',
            then: { warn: ['deploy'] },
            reason: 'Take care',
            ...written.rule
        }
    ]
})

/** Every object and array in a value, itself included. */
function containers(value: unknown) {
    const found: object[] = []

    walkJson(value, (item) => {
        if (item !== null && typeof item === 'object') {
            found.push(item)
        }
    })

    return found
}

const staging = { id: 'staging', name: 'Staging' }
const production = { id: 'production', name: 'Production', protected: true }
const required = (...environments: Written[]) =>
    parseConfig(documentWith({ environments })).config?.environments.map(
        (environment) => environment.policies.approvals.required
    )

describe('defaults', () => {
    it('asks a protected environment for approval after an unprotected one was parsed', () => {
        expect(required(staging)).toEqual([0])
        expect(required(production)).toEqual([1])
    })

    it('asks an unprotected environment for no approval after a protected one was parsed', () => {
        expect(required(production)).toEqual([1])
        expect(required(staging)).toEqual([0])
    })

    it('decides the approvals of each environment in one document by itself', () => {
        expect(required(staging, production)).toEqual([0, 1])
        expect(required(production, staging)).toEqual([1, 0])
    })

    it.each([
        ['left out', documentWith()],
        [
            'written empty',
            documentWith({
                environments: [
                    { id: 'staging', name: 'Staging', policies: {} },
                    { id: 'production', name: 'Production', policies: {} }
                ],
                releaseType: { enrich: {}, lifecycle: {} },
                action: { guards: {}, lock: {}, result: {} },
                rule: { appliesTo: {} }
            })
        ]
    ])('shares no object or array between parses when optional parts are %s', (_, document) => {
        const text = JSON.stringify(document)
        const first = parseConfig(text)
        expect(first.issues).toEqual([])

        const expected = cloneJson(first.config)
        const held = containers(first.config)
        const distinct = new Set(held)
        expect(distinct.size).toBe(held.length)

        for (const item of held) {
            if (Array.isArray(item)) {
                item.push('changed')
            } else {
                Object.assign(item, { changed: true })
            }
        }

        const second = parseConfig(text).config
        expect(second).toEqual(expected)
        expect(containers(second).filter((item) => distinct.has(item))).toEqual([])
    })

    // The documents above reach only some defaults, so this visits every fallback in the schema. zod validates
    // none of them and TypeScript lets a function return an unknown key: each is read by its own schema.
    it('builds every fallback of the schema anew, and as its own schema reads it', () => {
        let visited = 0

        z.toJSONSchema(projectConfigSchema, {
            io: 'input',
            unrepresentable: 'any',
            override: ({ zodSchema, path }) => {
                const def = zodSchema._zod.def as
                    | z.core.$ZodDefaultDef
                    | z.core.$ZodPrefaultDef
                    | z.core.$ZodCatchDef

                if (def.type !== 'default' && def.type !== 'prefault' && def.type !== 'catch') {
                    return
                }

                const give = () =>
                    def.type === 'catch' ? def.catchValue({} as z.core.$ZodCatchCtx) : def.defaultValue
                const at = `${def.type} at ${path.join('.')}`
                const given = give()
                const held = new Set(containers(given))
                const read = z.safeParse(def.innerType, given)
                const shared = containers(give()).filter((item) => held.has(item))

                visited += 1
                expect.soft(shared, at).toEqual([])
                expect.soft(read.error?.issues, at).toBeUndefined()

                // A prefault is input for its schema to complete; the others go into the document as they are.
                if (read.success && def.type !== 'prefault') {
                    expect.soft(read.data, at).toEqual(given)
                }
            }
        })

        expect(visited).toBeGreaterThan(0)
    })
})
