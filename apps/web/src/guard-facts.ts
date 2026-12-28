// SPDX-License-Identifier: Apache-2.0
// An action and the places it runs in, as the guard rules of `config-model` read them: what the draft says,
// over what the schema fills in where it says nothing. So the builder says what publishing would come to, by
// the rules the server judges a run by. The draft may hold anything: what is not of its kind is not read.

import {
    type Action,
    actionPlaces,
    type Environment,
    type ProjectRole,
    projectConfigSchema
} from '@grantgate/config-model'
import type { Place } from './action-facts.ts'
import { isObject, member, strings } from './draft-document.ts'

export const GUARD_DEFAULTS = projectConfigSchema.shape.actions.unwrap().element.shape.guards.parse(undefined)
const POLICIES = projectConfigSchema.shape.environments.element.shape.policies.parse(undefined)

export interface Principals {
    roles: ProjectRole[]
    users: string[]
    groups: string[]
}

/** A list of who may, where one is written. */
export const principalsOf = (value: unknown): Principals | undefined =>
    isObject(value)
        ? {
              roles: strings(value.roles) as ProjectRole[],
              users: strings(value.users),
              groups: strings(value.groups)
          }
        : undefined

/** What is written of the approvals, each of its own kind only. */
function approvalsOf(value: unknown) {
    const required = member(value, 'required')
    const preventSelfApproval = member(value, 'preventSelfApproval')
    const expiresAfter = member(value, 'expiresAfter')

    return {
        ...(typeof required === 'number' && { required }),
        ...(typeof preventSelfApproval === 'boolean' && { preventSelfApproval }),
        ...(typeof expiresAfter === 'string' && { expiresAfter })
    }
}

export function guardedAction(action: Record<string, unknown>): Pick<Action, 'guards' | 'style'> {
    const written = member(action, 'guards')
    const confirm = member(written, 'confirm')
    const stepUp = member(written, 'stepUp')

    return {
        style: action.style as Action['style'],
        guards: {
            ...GUARD_DEFAULTS,
            run: principalsOf(member(written, 'run')) ?? GUARD_DEFAULTS.run,
            approve: principalsOf(member(written, 'approve')),
            approvals: approvalsOf(member(written, 'approvals')),
            ...(typeof confirm === 'string' && { confirm: confirm as Action['guards']['confirm'] }),
            ...(typeof stepUp === 'boolean' && { stepUp }),
            reasonRequired: member(written, 'reasonRequired') === true
        }
    }
}

export function environmentOf(place: Place) {
    const approvals = member(place.policies, 'approvals')

    return {
        id: place.id,
        name: place.name,
        protected: place.protected,
        policies: {
            ...POLICIES,
            ...(member(place.policies, 'stepUp') === true && { stepUp: true }),
            businessHours: member(place.policies, 'businessHours') ?? null,
            approvals: {
                ...POLICIES.approvals,
                ...approvalsOf(approvals),
                approvers: principalsOf(member(approvals, 'approvers'))
            }
        }
    } as Environment
}

/** Where the action is run: in its environments, or without one (null) where it names none. */
export const guardedPlaces = (action: Record<string, unknown>, places: readonly Place[]) =>
    actionPlaces(
        { environments: places.map(environmentOf) },
        { availability: { environments: strings(member(action.availability, 'environments')) } as never }
    )
