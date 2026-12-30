// SPDX-License-Identifier: Apache-2.0
// Availability (04 §10.3): the kinds of release, places and statuses an action is there for, and whether its
// runs deploy there.

import { RELEASE_STATUSES } from '@grantgate/config-model'
import { useId, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { actionsOf, environmentsOf, releaseTypesOf, strings, summaryOf } from '../action-facts.ts'
import { askText, joinAnd } from '../builder-words.ts'
import { member, type Step } from '../draft-document.ts'
import { HelpBox } from '../help-button.tsx'
import { PlaceFlag } from '../place-flag.tsx'
import { emptied, type SectionForm } from './action-basics.tsx'
import { Choices } from './choices.tsx'
import { ExpressionField } from './expression-field.tsx'
import { messageIds, Problems } from './problems.tsx'

/** Locks that are by an environment, which an action without one cannot have. */
const BY_PLACE = ['release_environment', 'environment']

/** Whether a field here says a problem itself: `path` is where it stands in the action. */
export function saidByAvailability(path: readonly Step[], code: string, action: Record<string, unknown>) {
    const [section, field, ...inner] = path
    // Its box is there where the action has a place to deploy to.
    if (section === 'deploys') return strings(member(action.availability, 'environments')).length > 0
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
            {places.length > 0 && (
                <Deploys action={action} published={published} found={found(['deploys'])} put={put} />
            )}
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
            <HelpBox topic="action.availability.visibleWhen" name={t('action.availability.when')}>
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
            </HelpBox>
        </fieldset>
    )
}

/** Ticked unless the action says its runs deploy nothing, which is all that is written of it. */
function Deploys({
    action,
    published,
    found,
    put
}: Pick<SectionForm, 'action' | 'published' | 'put'> & { found: ReturnType<SectionForm['found']> }) {
    const { t } = useTranslation('build')
    const id = useId()
    const live = actionsOf(published).find((each) => each.id === action.id)
    const by = [`${id}-hint`, ...messageIds(`${id}-found`, found)].join(' ')

    return (
        <div className="control">
            <label className="check">
                <input
                    type="checkbox"
                    checked={action.deploys !== false}
                    aria-describedby={by}
                    onChange={(event) => {
                        // Ticked, it is written only where the published action writes it so.
                        const unsaid = member(live, 'deploys') === true ? true : undefined
                        put(['deploys'], event.target.checked ? unsaid : false, 'choice')
                    }}
                />
                {t('action.availability.deploys')}
            </label>
            <p className="help" id={`${id}-hint`}>
                {t('action.availability.deploysHelp')}
            </p>
            {found.length > 0 && <Problems id={`${id}-found`} found={found} />}
        </div>
    )
}
