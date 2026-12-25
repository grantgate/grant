// SPDX-License-Identifier: Apache-2.0
// What a page says where the roles in a project could not be read, with the way to ask again.

import { isNotFound } from './api.ts'
import type { ProjectAccess } from './project-access.ts'
import { ErrorNote } from './ui.tsx'

const STALE = 'Your roles could not be checked again, so what this page offers may be out of date.'

/** Nothing where the last read answered. */
export function AccessNote({
    access,
    unknown,
    besides
}: {
    access: ProjectAccess
    /** What the page cannot tell without an answer. */
    unknown: string
    /** An error the page says already: that a project is not there is said once. */
    besides?: unknown
}) {
    const { again } = access

    if (isNotFound(access.error) && isNotFound(besides)) return null

    return (
        <ErrorNote error={access.error}>
            <p className="mt-1">{access.state === 'known' ? STALE : unknown}</p>
            {again && (
                // Not `disabled` while it asks, which would take the focus from whoever pressed it.
                <button
                    type="button"
                    className="mt-1 underline"
                    disabled={again.stopped}
                    aria-disabled={again.asking}
                    onClick={() => {
                        if (!again.asking) again.ask()
                    }}
                >
                    {again.asking ? 'Checking…' : 'Retry checking your roles'}
                </button>
            )}
        </ErrorNote>
    )
}
