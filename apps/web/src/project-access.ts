// SPDX-License-Identifier: Apache-2.0
// What the person may do in one project: their roles in the organization and in it, as the server judges a
// request about the project (12 §12.3).

import type { Permission } from '@grantgate/config-model'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { ApiError, apiFor, isRefused } from './api.ts'
import type { PinnedOrganization } from './org-gate.tsx'

/** Every project's answer, to read them again after a refusal. */
export const PROJECT_ACCESS = 'project-access'

export interface ProjectAccess {
    /**
     * `loading`: nothing is known yet. `known`: an answer is held, which `error` says may be out of date
     * where a read failed since. `failed`: no answer, and asking again may help. `refused`: the roles do
     * not allow it, until a later read says otherwise, or there is nothing here to ask about.
     */
    state: 'loading' | 'known' | 'failed' | 'refused'
    /** In `known` only. */
    permissions: readonly Permission[] | undefined
    /** What the last read failed with. */
    error: unknown
    /** Waiting for the network before the first read. */
    waiting: boolean
    /** Asks again, where that may help. */
    again: { asking: boolean; stopped: boolean; ask: () => void } | undefined
}

/** A session that ended or changed: nothing about the roles, and put right by signing in again. */
const aboutTheSession = (error: unknown) =>
    error instanceof ApiError && (error.status === 401 || error.code === 'auth.session_changed')

/** `project` as the page's address has it: one query for all of a page, so that its parts agree. */
export function useProjectPermissions(project: string, organization: PinnedOrganization): ProjectAccess {
    const queryClient = useQueryClient()
    const access = useQuery({
        queryKey: [PROJECT_ACCESS, organization.id, organization.viewer, project],
        queryFn: async (): Promise<{ permissions?: Permission[]; refusal?: ApiError }> => {
            try {
                // For the person it is kept under: refused once someone else is signed in.
                return await apiFor(organization.id, organization.viewer).projectPermissions(project)
            } catch (caught) {
                // That the roles do not allow it is an answer, not a failed read: it takes the place of what
                // was held, and stands through later failures.
                if (caught instanceof ApiError && caught.code === 'auth.forbidden') return { refusal: caught }
                // The gate looks again at who is signed in, as after any request refused for that.
                if (aboutTheSession(caught)) void queryClient.invalidateQueries({ queryKey: ['me'] })
                throw caught
            }
        },
        enabled: !organization.stopped,
        // A role can be given or taken at any time: every page that needs it asks again.
        gcTime: 0
    })
    // A read with nothing held starts over when it is asked again: what it failed with is kept meanwhile.
    const [failed, setFailed] = useState<unknown>(null)

    if (access.error && access.error !== failed) setFailed(access.error)

    const held = access.data
    const error = held?.refusal ?? access.error ?? (held ? null : failed)
    // What is held stays through any failed read, so that a page keeps what was typed on it.
    const state = held?.refusal
        ? 'refused'
        : held
          ? 'known'
          : !error
            ? 'loading'
            : isRefused(error) && !aboutTheSession(error)
              ? 'refused'
              : 'failed'

    return {
        state,
        permissions: state === 'known' ? held?.permissions : undefined,
        waiting: access.isPaused,
        error,
        again:
            error && state !== 'refused'
                ? {
                      asking: access.isFetching,
                      // Not before the gate lets the page go on.
                      stopped: organization.stopped || organization.sessionEnded === true,
                      ask: () => void access.refetch()
                  }
                : undefined
    }
}
