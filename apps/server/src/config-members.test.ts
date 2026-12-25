// SPDX-License-Identifier: Apache-2.0
// Who may run and approve, as publishing asks it of the members there are (03 §8.6).

import { isRunApproverEligible } from '@grantgate/auth'
import { type Action, type Environment, parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { checkConfig, DEFAULT_GUARDRAILS, uuidv7Generator } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { configMembers } from './config-members.ts'
import { mayRunAction } from './run-shared.ts'

const ids = uuidv7Generator({ now: () => new Date('2026-12-26T10:00:00Z') })

type Member = Parameters<typeof configMembers>[0][number]

const member = (more: Partial<Member> = {}): Member => ({
    userId: ids.next(),
    orgRole: 'member',
    projectRoles: [],
    roleExpiries: {},
    verifiedEmail: null,
    ...more
})

/** One action in one environment. */
function documentWith(guards: object = {}, environment: object = { protected: true }) {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [{ id: 'production', name: 'Production', ...environment }],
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
                availability: { releaseTypes: ['web'], environments: ['production'] },
                executor: { kind: 'manual.checklist' },
                result: { mode: 'manual' },
                guards
            }
        ]
    }
}

/** An action and the environment it runs in, as a parsed document holds them. */
function place(guards?: object, environment?: object) {
    const parsed = parseConfig(documentWith(guards, environment))

    return {
        action: parsed.config?.actions[0] as Action,
        environment: parsed.config?.environments[0] as Environment
    }
}

const counted = (members: Member[], { action, environment } = place()) =>
    configMembers(members).approvers(action, environment)

const deployer = () => member({ projectRoles: ['deployer'] })
const approver = () => member({ projectRoles: ['approver'] })
/** Runs and approves: a project admin. */
const admin = () => member({ projectRoles: ['project_admin'] })

describe('who may run', () => {
    it('is whoever the run list takes, by role or verified email', () => {
        const { action } = place()
        const listed = place({ run: { users: ['Ann@acme.test'] } }).action

        expect(configMembers([deployer()]).canRun(action)).toBe(true)
        expect(configMembers([member({ orgRole: 'owner' })]).canRun(action)).toBe(true)
        expect(configMembers([member(), approver()]).canRun(action)).toBe(false)
        expect(configMembers([]).canRun(action)).toBe(false)
        // Listed by email, but an unverified one is read as none, and a role is still needed to run at all.
        expect(configMembers([deployer()]).canRun(listed)).toBe(false)
        expect(
            configMembers([member({ verifiedEmail: 'ann@acme.test', projectRoles: ['deployer'] })]).canRun(
                listed
            )
        ).toBe(true)
        expect(configMembers([member({ verifiedEmail: 'ann@acme.test' })]).canRun(listed)).toBe(false)
    })

    it('is nobody when the list names teams alone, which Grant does not support yet', () => {
        const { action } = place({ run: { groups: ['github:acme/release'] } })

        expect(configMembers([admin()]).canRun(action)).toBe(false)
    })
})

describe('how many can approve a run', () => {
    it('does not count who asked for it', () => {
        // Alone, the one who may approve is the one who asks.
        expect(counted([admin()])).toBe(0)
        expect(counted([admin(), admin()])).toBe(1)
        expect(counted([deployer(), approver(), approver()])).toBe(2)
    })

    it('counts for whoever leaves the most: one who runs and does not approve', () => {
        expect(counted([admin(), admin(), deployer()])).toBe(2)
        expect(counted([admin(), approver(), deployer()])).toBe(2)
    })

    it('counts who asked where the configuration lets them approve their own run', () => {
        // Both must say so: an environment that keeps the default still prevents it.
        const self = { approvals: { required: 1, preventSelfApproval: false } }
        const open = place(self, { policies: { approvals: { preventSelfApproval: false } } })

        expect(counted([admin()], place(self, {}))).toBe(0)

        expect(counted([admin()], open)).toBe(1)
        expect(counted([admin(), admin()], open)).toBe(2)
    })

    it('counts every approver when nobody can run the action', () => {
        expect(counted([approver(), approver()])).toBe(2)
    })

    it('counts those the configuration names to approve, and no others', () => {
        const named = place({ approve: { users: ['bea@acme.test'] } })
        const bea = member({ verifiedEmail: 'bea@acme.test', projectRoles: ['approver'] })

        expect(counted([deployer(), approver(), bea], named)).toBe(1)
        expect(counted([deployer(), approver()], named)).toBe(0)
    })

    it('leaves out an account id Grant cannot use, for asking as for approving', () => {
        const odd = (role: 'approver' | 'deployer') => member({ userId: 'not-an-id', projectRoles: [role] })
        const codes = (members: Member[]) =>
            checkConfig(documentWith(), {
                connections: new Map(),
                guardrails: DEFAULT_GUARDRAILS,
                members: configMembers(members)
            })
                .warnings.map(({ code }) => code)
                .filter((code) => code === 'CFG-700' || code === 'CFG-713')

        expect(counted([deployer(), odd('approver')])).toBe(0)
        // Nobody but the admin can ask for a run, and then nobody is left to approve it.
        expect(codes([odd('deployer'), admin()])).toEqual(['CFG-713'])
        expect(codes([odd('deployer')])).toContain('CFG-700')
    })

    it('answers for members who are alike as asking about each would', () => {
        const roles = ['project_admin', 'builder', 'deployer', 'approver', 'viewer'] as const
        const addresses = [null, 'Ann@acme.test', 'bea@acme.test', 'cy@acme.test', 'unlisted@acme.test']
        // Every mix of project roles, each with a few of the addresses, some listed more than once.
        const everyone = Array.from({ length: 32 }, (_, mix) =>
            member({
                orgRole: mix === 5 ? 'admin' : 'member',
                projectRoles: roles.filter((_, bit) => mix & (1 << bit)),
                verifiedEmail: addresses[mix % addresses.length] ?? null
            })
        )
        const lists = [
            {},
            { run: { users: ['ann@acme.test'] }, approve: { users: ['bea@acme.test'] } },
            { run: { roles: ['viewer'], users: ['cy@acme.test'] }, approve: { roles: ['builder'] } },
            {
                run: { users: ['ann@acme.test', 'bea@acme.test'] },
                approve: { roles: ['deployer'], users: ['BEA@acme.test'] },
                approvals: { preventSelfApproval: false }
            }
        ]
        // Few enough of them, too, that who asks for the run changes the number.
        const crowds = [everyone, everyone.slice(0, 4), everyone.slice(9, 12), [everyone[4] as Member]]

        for (const guards of lists) {
            for (const environment of [{ protected: true }, {}]) {
                const { action, environment: at } = place(guards, environment)

                for (const crowd of crowds) {
                    const approvers = crowd.filter((each) => isRunApproverEligible(action, at, '', each))
                    const askers = crowd.filter((each) => mayRunAction(action, each))
                    const left = askers.map(
                        (asker) =>
                            approvers.filter((each) =>
                                isRunApproverEligible(action, at, `user:${asker.userId}`, each)
                            ).length
                    )
                    const members = configMembers(crowd)

                    expect(members.canRun(action)).toBe(askers.length > 0)
                    expect(members.approvers(action, at)).toBe(
                        left.length ? Math.max(...left) : approvers.length
                    )
                }
            }
        }
    })
})

describe('one action in several environments', () => {
    it('counts each for whom it names and lets, whichever was counted before', () => {
        const allowed = { preventSelfApproval: false }
        const document = documentWith({ approvals: allowed })
        const named = { ...allowed, approvers: { users: ['bea@acme.test'] } }
        const parsed = parseConfig({
            ...document,
            environments: [
                { id: 'production', name: 'Production', protected: true },
                { id: 'relaxed', name: 'Relaxed', policies: { approvals: allowed } },
                { id: 'named', name: 'Named', policies: { approvals: named } }
            ],
            actions: [
                {
                    ...document.actions[0],
                    availability: { releaseTypes: ['web'], environments: ['production', 'relaxed', 'named'] }
                }
            ]
        })
        const action = parsed.config?.actions[0] as Action
        const bea = member({ verifiedEmail: 'bea@acme.test', projectRoles: ['approver'] })
        const members = configMembers([admin(), admin(), bea])
        const counts = () =>
            parsed.config?.environments.map((environment) => members.approvers(action, environment))

        // Asked again, as every check of the same members would.
        expect([counts(), counts()]).toEqual([
            [2, 3, 1],
            [2, 3, 1]
        ])
    })
})

describe('whether who asks may approve', () => {
    it('is what the run goes by', () => {
        const open = { approvals: { preventSelfApproval: false } }
        const relaxed = { policies: { approvals: { preventSelfApproval: false } } }
        const prevents = ({ action, environment }: ReturnType<typeof place>) =>
            configMembers([]).preventsSelfApproval(action, environment)

        expect(prevents(place())).toBe(true)
        expect(prevents(place(open, relaxed))).toBe(false)
        expect(prevents(place(open, {}))).toBe(true)
    })
})
