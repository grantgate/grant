// SPDX-License-Identifier: Apache-2.0

import { SCHEMA_VERSION } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS, preparePublish } from './config-check.ts'
import type { ConfigMembers } from './ports.ts'

const context = { connections: new Map(), guardrails: DEFAULT_GUARDRAILS }

/** A checklist action over staging and a protected production, changed by `action`. */
const documentWith = (action: object = {}, availability: object = {}) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production', protected: true }
    ],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    actions: [
        {
            id: 'ship',
            label: 'Ship',
            availability: {
                releaseTypes: ['web'],
                environments: ['staging', 'production'],
                ...availability
            },
            executor: { kind: 'manual.checklist' },
            result: { mode: 'manual' },
            ...action
        }
    ]
})

/** What checking says about the members, with whoever may run, and as many approvers as `approvers` says. */
function said(
    document: unknown,
    { canRun = true, ownExcluded = true, approvers = (_: string | null): number => 0 } = {}
) {
    const asked: (string | null)[] = []
    const members: ConfigMembers = {
        canRun: () => canRun,
        preventsSelfApproval: () => ownExcluded,
        approvers(_action, environment) {
            asked.push(environment?.id ?? null)
            return approvers(environment?.id ?? null)
        }
    }
    const { errors, warnings } = checkConfig(document, { ...context, members })
    const ofMembers = warnings.filter(({ code }) => code === 'CFG-700' || code === 'CFG-713')
    // All of them are named, and told nothing their English does not say.
    expect(ofMembers.flatMap(untold)).toEqual([])

    return { asked, errors, warnings: ofMembers }
}

describe('what the members allow', () => {
    const teams = { groups: ['leads'] }
    /** `documentWith`, with the approvers that production names. */
    const productionApproves = (approvers: object, action: object = {}) => {
        const document = documentWith(action)
        const environments = document.environments.map((environment) =>
            environment.id === 'production'
                ? { ...environment, policies: { approvals: { approvers } } }
                : environment
        )

        return { ...document, environments }
    }

    it.each([
        ['run', documentWith({ guards: { run: teams } }), { canRun: false, approvers: () => 5 }],
        ['approve by the action', documentWith({ guards: { approve: teams } }), {}],
        ['approve by the environment', productionApproves(teams), {}]
    ])('leaves teams alone on who may %s to the refusal of the list', (_who, document, members) => {
        const { errors, warnings } = said(document, members)

        expect(errors.map(({ code }) => code)).toEqual(['CFG-506'])
        expect(warnings).toEqual([])
    })

    it('counts the approvers where the action’s own list takes the place of one of teams alone', () => {
        const document = productionApproves(teams, { guards: { approve: { roles: ['approver'] } } })
        const { errors, warnings } = said(document)

        // The list that no run can come to is only warned of (CFG-506), which is not of the members.
        expect(errors).toEqual([])
        expect(warnings.map(({ code }) => code)).toEqual(['CFG-713'])
    })

    it('warns that nobody can run an action, and stops nothing', () => {
        const { errors, warnings } = said(documentWith(), { canRun: false, approvers: () => 5 })

        expect(errors).toEqual([])
        expect(warnings).toEqual([
            expect.objectContaining({
                code: 'CFG-700',
                severity: 'warning',
                path: 'actions[ship].guards.run',
                message: expect.stringContaining('Nobody can run `ship` with the current members.')
            })
        ])
        // The role comes first: a name on the list alone lets nobody run.
        expect(warnings[0]?.message).toContain(
            'Give a member the deployer or project admin role in this project, or the organization owner or admin role, and then see that who may run it names them'
        )
    })

    it('warns of the environment that has fewer approvers than a run there needs', () => {
        const { asked, errors, warnings } = said(documentWith())

        expect(errors).toEqual([])
        // Staging asks for no approval, so nobody is counted for it.
        expect(asked).toEqual(['production'])
        expect(warnings).toEqual([
            expect.objectContaining({
                code: 'CFG-713',
                severity: 'warning',
                path: 'actions[ship].guards.approvals',
                params: { action: 'ship', n: 1, m: 0, environment: 'production' }
            })
        ])
        expect(warnings[0]?.message).toContain(
            '`ship` needs 1 approval in `production` but only 0 members can approve, not counting who asks for the run.'
        )
        expect(warnings[0]?.words).toEqual({
            id: 'CFG-713',
            params: { action: 'ship', n: 1, m: 0, env: 'production', where: 'here', without: 'yes' }
        })
    })

    it('leaves who asks out of the words where they may approve their own run', () => {
        const { warnings } = said(documentWith(), { ownExcluded: false })

        expect(warnings[0]?.message).toContain('but only 0 members can approve. Allow more')
        expect(warnings[0]?.words).toMatchObject({ params: { without: 'no' } })
    })

    it('counts for each environment what the action asks there', () => {
        const guards = { approvals: { required: 2 } }
        const { asked, warnings } = said(documentWith({ guards }), {
            approvers: (environment) => (environment === 'staging' ? 2 : 1)
        })

        expect(asked).toEqual(['staging', 'production'])
        expect(warnings.map(({ params }) => params)).toEqual([
            { action: 'ship', n: 2, m: 1, environment: 'production' }
        ])
        expect(warnings[0]?.message).toContain('needs 2 approvals in `production` but only 1 member can')
    })

    it('counts for no environment when the action names none, and once for one it names twice', () => {
        const guards = { approvals: { required: 1 } }
        const nowhere = said(documentWith({ guards }, { environments: [] }))

        expect(nowhere.asked).toEqual([null])
        expect(nowhere.warnings[0]?.words).toMatchObject({ params: { where: 'anywhere' } })
        expect(nowhere.warnings.map(({ message }) => message)).toEqual([
            expect.stringContaining('`ship` needs 1 approval but only 0 members can approve')
        ])

        expect(said(documentWith({}, { environments: ['production', 'production'] })).asked).toEqual([
            'production'
        ])
    })

    it('says nothing when there are enough, or when nobody was asked', () => {
        expect(said(documentWith(), { approvers: () => 1 }).warnings).toEqual([])
        expect(
            checkConfig(documentWith(), context).warnings.filter(
                ({ code }) => code === 'CFG-700' || code === 'CFG-713'
            )
        ).toEqual([])
    })

    it('has a publish wait for the warning to be acknowledged, not stop', () => {
        const prepared = preparePublish(documentWith(), undefined, {
            ...context,
            requireApprovalForProtectedScope: true,
            members: { canRun: () => false, approvers: () => 0, preventsSelfApproval: () => true }
        })

        expect(prepared.ok).toBe(true)
        expect(prepared.warnings.map(({ code }) => code)).toEqual(
            expect.arrayContaining(['CFG-700', 'CFG-713'])
        )
    })
})
