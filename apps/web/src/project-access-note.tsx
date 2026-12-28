// SPDX-License-Identifier: Apache-2.0
// What a page says where the roles in a project could not be read, with the way to ask again.

import { useTranslation } from 'react-i18next'
import { isNotFound } from './api.ts'
import type { ProjectAccess } from './project-access.ts'
import { ErrorNote } from './ui.tsx'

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
    const { t } = useTranslation('common')
    const { again } = access

    if (isNotFound(access.error) && isNotFound(besides)) return null

    return (
        <ErrorNote error={access.error}>
            <p>{access.state === 'known' ? t('access.stale') : unknown}</p>
            {again && (
                // Not `disabled` while it asks, which would take the focus from whoever pressed it.
                <button
                    type="button"
                    className="underline"
                    disabled={again.stopped}
                    aria-disabled={again.asking}
                    onClick={() => {
                        if (!again.asking) again.ask()
                    }}
                >
                    {again.asking ? t('access.checking') : t('access.retry')}
                </button>
            )}
        </ErrorNote>
    )
}
