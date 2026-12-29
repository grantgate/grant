// SPDX-License-Identifier: Apache-2.0
// Availability (04 §10.3): the kinds of release, places and statuses an action is there for.

import { RELEASE_STATUSES } from '@grantgate/config-model'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { environmentsOf, releaseTypesOf, strings, summaryOf } from '../action-facts.ts'
import { askText, joinAnd } from '../builder-words.ts'
import { member, type Step } from '../draft-document.ts'
import { HelpButton } from '../help-button.tsx'
import { PlaceFlag } from '../place-flag.tsx'
import { emptied, type SectionForm } from './action-basics.tsx'
import { Choices } from './choices.tsx'
import { ExpressionField } from './expression-field.tsx'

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
    const { t } = useTranslation('build')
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
                legend={t('action.availability.kinds')}
                options={releaseTypesOf(document)}
                chosen={types}
                onChoose={(chosen) => put(['availability', 'releaseTypes'], chosen, 'choice')}
                error={types.length ? undefined : t('action.availability.chooseKind')}
            />
            <Choices
                legend={t('action.availability.places')}
                options={environmentsOf(document).map((place) => ({
                    id: place.id,
                    name: place.name,
                    face: <PlaceFlag name={place.name} color={place.color} protected={place.protected} />
                }))}
                chosen={places}
                onChoose={choose}
            >
                {nowhere ? (
                    <p className="help">{t('action.availability.unknown')}</p>
                ) : (
                    summary.beforeAsks.map((ask, index) => {
                        const what = askText([{ ...ask, on: null }], t)

                        return ask.on ? (
                            // biome-ignore lint/suspicious/noArrayIndexKey: asks have no other identity and no state
                            <p key={index} className="help">
                                <Trans
                                    i18nKey="action.availability.asksRunOn"
                                    ns="build"
                                    values={{ places: <>{joinAnd(ask.on, t)}</>, asks: <>{what}</> }}
                                />
                            </p>
                        ) : (
                            // biome-ignore lint/suspicious/noArrayIndexKey: asks have no other identity and no state
                            <p key={index} className="help">
                                <Trans
                                    i18nKey="action.availability.asksRun"
                                    ns="build"
                                    values={{ asks: <>{what}</> }}
                                />
                            </p>
                        )
                    })
                )}
                {!places.length && (
                    <p className="help" role="status">
                        {scope !== 'release'
                            ? `${t('action.availability.noPlaceAsk')}${BY_PLACE.includes(scope) ? t('action.availability.lockNeedsPlace') : ''}`
                            : replaced
                              ? t('action.availability.lockChanged')
                              : t('action.availability.lockByRelease')}
                    </p>
                )}
            </Choices>
            <Choices
                legend={t('action.availability.statuses')}
                options={RELEASE_STATUSES.map((status) => ({
                    id: status,
                    name: t(`action.status.${status}`)
                }))}
                chosen={statuses}
                onChoose={(chosen) => put(['availability', 'releaseStatuses'], chosen, 'choice')}
                error={statuses.length ? undefined : t('action.availability.chooseStatus')}
            />
            <div className="helpbox" data-help="action.availability.visibleWhen">
                <div>
                    <ExpressionField
                        label={t('action.availability.when')}
                        context="action.visibleWhen"
                        value={typeof when === 'string' ? when : ''}
                        problems={found(['availability', 'visibleWhen'])}
                        help={t('action.availability.whenHelp')}
                        onChange={(value) =>
                            put(
                                ['availability', 'visibleWhen'],
                                value || emptied(action, published, ['availability', 'visibleWhen'])
                            )
                        }
                    />
                </div>
                <HelpButton topic="action.availability.visibleWhen" name={t('action.availability.when')} />
            </div>
        </fieldset>
    )
}
