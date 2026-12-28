// SPDX-License-Identifier: Apache-2.0
// The names offered for a template of an action. That publishing takes each of them is checked in core.

import { describe, expect, it } from 'vitest'
import { offeredNames } from './offered-names.ts'
import { RESULT_NAMES } from './run-names.ts'

const input = (key: string, type = 'text') => ({ key, type })
const field = (key: string) => ({ key, type: 'text' })
const document = {
    variables: [{ key: 'REGION' }],
    releaseTypes: [
        { id: 'web', fields: [field('image')] },
        { id: 'other', fields: [field('elsewhere')] }
    ]
}
const action = (inputs: unknown[] = [], environments: string[] = ['staging']) => ({
    availability: { releaseTypes: ['web'], environments },
    inputs
})
const offered = (of: unknown, on: unknown = document) => offeredNames(on, of).flatMap(({ names }) => names)

describe('the names offered for a template', () => {
    it('hold the project’s own: the fields of the action’s release types, variables and inputs', () => {
        const names = offered(
            action([
                input('ticket'),
                input('from', 'release'),
                input('who', 'user'),
                input('dry_run', 'boolean')
            ])
        )

        expect(names).toEqual(
            expect.arrayContaining([
                'release.tag',
                'release.version.raw',
                'release.fields.image',
                'project.vars.REGION',
                'environment.name',
                'inputs.ticket',
                'inputs.dry_run',
                'inputs.from.tag',
                'inputs.who.email',
                'actor.email',
                'run.requestedBy.name',
                'now'
            ])
        )
    })

    it('hold for a result text what the card of an ended run has, and no input', () => {
        const names = offeredNames(document, action([input('ticket')]), RESULT_NAMES).flatMap(
            (space) => space.names
        )

        expect(names).toEqual(
            expect.arrayContaining([
                'run.startedAt',
                'run.finishedAt',
                'run.durationSeconds',
                'run.externalUrl',
                'environment.name',
                'actor.name'
            ])
        )
        for (const never of [
            'run.attempt',
            'actor.orgRole',
            'actor.roles',
            'environment.lockReason',
            'inputs.ticket'
        ]) {
            expect(names).not.toContain(never)
        }
    })

    it('hold the fields of every release type where the action names none', () => {
        const names = offered({ availability: { releaseTypes: [] } })

        expect(names).toEqual(expect.arrayContaining(['release.fields.image', 'release.fields.elsewhere']))
    })

    it('hold none that a run has no value for, nor a secret', () => {
        const names = offered(action([input('api_key', 'secret')]))

        for (const never of [
            'inputs.api_key',
            'release.fields.elsewhere',
            'release.commit.message',
            'release.deployments',
            'actor.groups',
            'run.startedAt'
        ]) {
            expect(names).not.toContain(never)
        }
    })

    it('hold no environment for an action that has none', () => {
        const names = offered(action([], []))

        expect(names.filter((name) => name.startsWith('environment'))).toEqual([])
    })

    it('are read from a draft however it is written', () => {
        const loose = {
            inputs: [
                { key: 'x' },
                { type: 'text' },
                3,
                null,
                input('a', 'constructor'),
                input('b', 'toString'),
                input('c', '__proto__'),
                { key: 'd', type: { toString: 1 } }
            ],
            availability: null
        }
        const names = offered(loose, { releaseTypes: 'later', variables: [null, { key: 'OK' }] })

        expect(names).toContain('project.vars.OK')
        expect(names.filter((name) => name.startsWith('inputs.'))).toEqual([])
    })

    it('hold one of two inputs with one key, the last, which publishing keeps', () => {
        const names = offered(action([input('twin', 'text'), input('twin', 'user')]))

        expect(names.filter((name) => name.startsWith('inputs.'))).toEqual([
            'inputs.twin.id',
            'inputs.twin.email',
            'inputs.twin.name'
        ])
    })

    it('hold no key that could not be published', () => {
        const keys = ['Upper', 'dry-run', 'a b', '1st', 'grant_context', 'constructor', 'prototype']
        const names = offered(action(keys.map((key) => input(key))), {
            variables: ['lower', 'A B', 'A-B', 'GOOD'].map((key) => ({ key })),
            releaseTypes: [{ id: 'web', fields: keys.map(field) }]
        })

        expect(names.filter((name) => /^(inputs|release\.fields|project\.vars)\./.test(name))).toEqual([
            'project.vars.GOOD'
        ])
    })
})
