// SPDX-License-Identifier: Apache-2.0
// What the members may do, as publishing asks it (03 §8.6): by the functions a run is admitted and its
// approval counted by, so that the warnings cannot say otherwise.

import { isRunApproverEligible } from '@grantgate/auth'
import {
    type Action,
    type Environment,
    preventsSelfApproval,
    runApproverPrincipals
} from '@grantgate/config-model'
import type { ConfigMembers } from '@grantgate/core'
import { type ProjectRoleStore, usableAccountId } from '@grantgate/db'
import { mayRunAction } from './run-shared.ts'

type Candidates = Awaited<ReturnType<ProjectRoleStore['listApprovalCandidates']>>
type Member = Candidates[number]
type Principals = ReturnType<typeof runApproverPrincipals>

/** Members the rules cannot tell apart: `member` stands for `count` of them. */
interface Alike {
    member: Member
    count: number
}

function tally(groups: Map<string, Alike>, key: string, member: Member) {
    const group = groups.get(key)

    if (group) group.count++
    else groups.set(key, { member, count: 1 })
}

const addressesOf = (users: readonly string[] = []) => new Set(users.map((user) => user.toLowerCase()))

/** What `map` holds under `key`, made and kept when it holds nothing. */
function kept<K, V>(map: Map<K, V>, key: K, make: () => V): V {
    let value = map.get(key)
    if (value === undefined) {
        value = make()
        map.set(key, value)
    }
    return value
}

const rolesOf = ({ orgRole, projectRoles }: Member) => `${orgRole} ${[...projectRoles].sort()}`

/**
 * An organization can have thousands of members, and a configuration asks about each action in each of its
 * environments. The rules see of a member their roles, and of their address only whether a list names it,
 * so members who are alike in both are asked about once.
 */
export function configMembers(candidates: Candidates): ConfigMembers {
    const byRoles = new Map<string, Alike>()
    const byAddress = new Map<string, Array<{ member: Member; roles: string }>>()

    for (const member of candidates) {
        // Admission refuses an account id Grant cannot use, for asking for a run as for approving one.
        if (!usableAccountId(member.userId)) continue
        const roles = rolesOf(member)
        tally(byRoles, roles, member)
        if (member.verifiedEmail === null) continue
        kept(byAddress, member.verifiedEmail.toLowerCase(), () => []).push({ member, roles })
    }

    /** The members as the lists for an action there see them: each kind once, however many it holds. */
    function alike(action: Action, environment: Environment | null): Alike[] {
        const run = addressesOf(action.guards.run.users)
        const approve = addressesOf(runApproverPrincipals(action, environment)?.users)
        const named = new Map<string, Alike>()
        const taken = new Map<string, number>()

        for (const address of new Set([...run, ...approve])) {
            for (const { member, roles } of byAddress.get(address) ?? []) {
                tally(named, `${roles} ${run.has(address)} ${approve.has(address)}`, member)
                taken.set(roles, (taken.get(roles) ?? 0) + 1)
            }
        }
        const unnamed = [...byRoles].flatMap(([roles, { member, count }]) => {
            const rest = count - (taken.get(roles) ?? 0)
            // Whoever stands for them may be named: without the address they are as the rest are.
            return rest ? [{ member: { ...member, verifiedEmail: null }, count: rest }] : []
        })

        return [...unnamed, ...named.values()]
    }

    function countApprovers(action: Action, environment: Environment | null) {
        let eligible = 0
        let someoneRuns = false
        // Whether someone may run it without being one of the approvers their run would lose.
        let keepsAll = false

        for (const { member, count } of alike(action, environment)) {
            const approves = isRunApproverEligible(action, environment, '', member)
            if (approves) eligible += count
            if (!mayRunAction(action, member)) continue
            someoneRuns = true
            keepsAll ||=
                !approves || isRunApproverEligible(action, environment, `user:${member.userId}`, member)
        }

        return someoneRuns && !keepsAll ? eligible - 1 : eligible
    }

    // Of an environment, the rules see whom it names to approve and whether it keeps who asks from
    // approving, so an action's environments that are alike in both are counted once.
    const counted = new Map<Action, Map<Principals, Map<boolean, number>>>()

    return {
        canRun: (action) => alike(action, null).some(({ member }) => mayRunAction(action, member)),
        preventsSelfApproval,
        approvers(action, environment) {
            const named = runApproverPrincipals(action, environment)
            const byNamed = kept(counted, action, () => new Map<Principals, Map<boolean, number>>())
            const bySelf = kept(byNamed, named, () => new Map<boolean, number>())

            return kept(bySelf, preventsSelfApproval(action, environment), () =>
                countApprovers(action, environment)
            )
        }
    }
}
