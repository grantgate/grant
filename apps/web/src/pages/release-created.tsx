// SPDX-License-Identifier: Apache-2.0
// What became of a release just sent from the form, said on its page: created, or already there; still
// building, with the fields it waits for; and what the server warns of.

import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { ReleaseView } from '../api.ts'
import { kept } from '../said.tsx'
import type { Created, FormType } from './release-form.ts'

const OUTCOME_KEY = {
    created: 'releases.outcomeCreated',
    unchanged: 'releases.outcomeUnchanged',
    updated: 'releases.outcomeUpdated',
    status_changed: 'releases.outcomeStatusChanged',
    reannounced: 'releases.outcomeReannounced'
} as const

export function CreatedNote({
    created,
    release,
    type
}: {
    created: Created
    /** Left out where it could not be read: what became of the send is said all the same. */
    release?: ReleaseView
    /** The release's type as the form reads it, for the labels of its fields. */
    type?: FormType | undefined
}) {
    const { t } = useTranslation('operate')
    const note = useRef<HTMLDivElement>(null)
    const fields = type?.fields ?? []
    const missing =
        release?.status === 'building'
            ? fields.filter((field) => field.required && !Object.hasOwn(release.fields, field.key))
            : []
    // The line above says of a missing field that it is required: the warning that says the same is left out.
    const warnings = created.warnings.filter(
        ({ field, message }) =>
            !(missing.some(({ key }) => key === field) && message.startsWith(`${field} is required `))
    )

    // The page that was pressed on is gone: what says what happened takes the focus.
    useEffect(() => {
        note.current?.focus()
    }, [])

    return (
        <div ref={note} role="status" tabIndex={-1} className="space-y-1 rounded-md border p-3 text-sm">
            <p>{t(OUTCOME_KEY[created.outcome], { tag: created.tag })}</p>
            {missing.length > 0 && (
                <p>
                    {t('releases.staysBuilding', {
                        fields: missing.map(({ label }) => label).join(', ')
                    })}
                </p>
            )}
            {warnings.length > 0 && (
                <ul className="list-disc pl-6">
                    {warnings.map((warning) => (
                        <li key={`${warning.field} ${warning.message}`}>
                            {fields.find(({ key }) => key === warning.field)?.label ?? warning.field}:{' '}
                            {kept(warning.words, 'message', warning.message)}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}
