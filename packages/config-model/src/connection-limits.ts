// SPDX-License-Identifier: Apache-2.0
// The limits on who may use a connection, and the one judgement of them, for every check to make.

/** Kept on the connection, and set by who manages the organization's connections. */
export interface ConnectionLimits {
    /** The projects that may use it: null is every project, and an empty list none. */
    projectIds: readonly string[] | null
    /** Its actions are sent only to a protected environment. */
    protectedOnly: boolean
}

export type ConnectionRefusal = 'project_not_allowed' | 'environment_not_protected'

/**
 * Why a project may not use a connection, or undefined where it may. `environment` is where the use is sent:
 * null where it is sent to no environment, and 'not_judged' for what belongs to none, as channels and
 * sources do.
 */
export function connectionRefusal(
    { projectIds, protectedOnly }: ConnectionLimits,
    projectId: string,
    environment: { protected: boolean } | null | 'not_judged'
): ConnectionRefusal | undefined {
    const wanted = projectId.toLowerCase()

    if (projectIds !== null && !projectIds.some((id) => id.toLowerCase() === wanted)) {
        return 'project_not_allowed'
    }
    if (protectedOnly && environment !== 'not_judged' && environment?.protected !== true) {
        return 'environment_not_protected'
    }

    return undefined
}
