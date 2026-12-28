// SPDX-License-Identifier: Apache-2.0
// Availability (04 §10.3): the kinds of release, places and statuses an action is there for.

import { RELEASE_STATUSES } from '@grantgate/config-model'
import { useState } from 'react'
import { environmentsOf, listed, releaseTypesOf, strings, summaryOf } from '../action-facts.ts'
import { member, type Step } from '../draft-document.ts'
import { PlaceFlag } from '../place-flag.tsx'
import { emptied, type SectionForm } from './action-basics.tsx'
import { Choices } from './choices.tsx'
import { ExpressionField } from './expression-field.tsx'

const STATUSES: Record<(typeof RELEASE_STATUSES)[number], string> = {
    building: 'Building',
    ready: 'Ready',
    failed: 'Failed',
    superseded: 'Superseded',
    withdrawn: 'Withdrawn'
}
/** Locks that are by an environment, which an action without one cannot have. */
const BY_PLACE = ['release_environment', 'environment']

/** Whether a field here says a problem itself: `path` is where it stands in the action. */
export function saidByAvailability(path: readonly Step[], code: string, action: Record<string, unknown>) {
    const [section, field, ...inner] = path
    if (section !== 'availability' || typeof field !== 'string') return false
    if (field === 'visibleWhen') return true
    // That one is empty, its boxes say in their own words.
    const boxes = field === 'releaseTypes' || field === 'releaseStatuses'

    return boxes && code === 'CFG-102' && !inner.length && !strings(member(action.availability, field)).length
}

export function Availability({ action, document, published, canEdit, found, put }: SectionForm) {
    const at = action.availability
    const types = strings(member(at, 'releaseTypes'))
    const places = strings(member(at, 'environments'))
    const statuses =
        member(at, 'releaseStatuses') === undefined ? ['ready'] : strings(member(at, 'releaseStatuses'))
    const when = member(at, 'visibleWhen')
    const scope = String(member(action.lock, 'scope') ?? 'release_environment')
    const summary = summaryOf(action, document, new Map())
    const nowhere = !summary.places.length && summary.missing.length > 0
    // The lock as it was before the last place was removed, to put back when one is chosen again.
    const [replaced, setReplaced] = useState<{ lock: unknown; scope: unknown } | null>(null)

    const choose = (chosen: string[]) => {
        put(['availability', 'environments'], chosen, 'choice')
        if (!chosen.length && BY_PLACE.includes(scope)) {
            // A lock by environment needs one (03 §8): the action is locked by its release without.
            setReplaced({ lock: action.lock, scope: member(action.lock, 'scope') })
            put(['lock', 'scope'], 'release', 'choice')
        } else if (chosen.length && replaced) {
            // Only what was written here is taken back.
            if (scope === 'release') {
                const made = replaced.lock === undefined && member(action.lock, 'group') === undefined
                if (made) put(['lock'], undefined, 'choice')
                else put(['lock', 'scope'], replaced.scope, 'choice')
            }
            setReplaced(null)
        }
    }

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            <Choices
                legend="Kinds of release it is for"
                options={releaseTypesOf(document)}
                chosen={types}
                onChoose={(chosen) => put(['availability', 'releaseTypes'], chosen, 'choice')}
                error={types.length ? undefined : 'Choose at least one kind of release.'}
            />
            <Choices
                legend="Where it can run"
                options={environmentsOf(document).map((place) => ({
                    id: place.id,
                    name: place.name,
                    face: <PlaceFlag name={place.name} color={place.color} protected={place.protected} />
                }))}
                chosen={places}
                onChoose={choose}
            >
                {nowhere ? (
                    <p className="help">What a run asks for is not known until its environments exist.</p>
                ) : (
                    summary.before.map(({ what, on }) => (
                        <p key={what} className="help">
                            {on ? `On ${listed(on)} a run` : 'A run'} asks for {what}.
                        </p>
                    ))
                )}
                {!places.length && (
                    <p className="help" role="status">
                        {scope !== 'release'
                            ? `A run does not ask for an environment.${BY_PLACE.includes(scope) ? ' The lock is by environment, so it needs one.' : ''}`
                            : replaced
                              ? 'The lock was changed to one at a time per release, as one by environment needs an environment. Choosing one puts it back.'
                              : 'With no environment, the lock is by the release.'}
                    </p>
                )}
            </Choices>
            <Choices
                legend="Releases it is offered on"
                options={RELEASE_STATUSES.map((status) => ({ id: status, name: STATUSES[status] }))}
                chosen={statuses}
                onChoose={(chosen) => put(['availability', 'releaseStatuses'], chosen, 'choice')}
                error={statuses.length ? undefined : 'Choose at least one status.'}
            />
            <ExpressionField
                label="Shown only when"
                context="action.visibleWhen"
                value={typeof when === 'string' ? when : ''}
                problems={found(['availability', 'visibleWhen'])}
                help="An expression (CEL) that is true where the button shows. Empty: it always does."
                onChange={(value) =>
                    put(
                        ['availability', 'visibleWhen'],
                        value || emptied(action, published, ['availability', 'visibleWhen'])
                    )
                }
            />
        </fieldset>
    )
}
