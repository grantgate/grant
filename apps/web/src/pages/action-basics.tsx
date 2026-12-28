// SPDX-License-Identifier: Apache-2.0
// Basics (04 §10.2): what the button says and how it looks, and the id it is known by.

import { ACTION_STYLES } from '@grantgate/config-model'
import type { TFunction } from 'i18next'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { actionsOf, capital, type Referrer } from '../action-facts.ts'
import { type IdHeld, type IdProblem, idHeld, idProblem } from '../action-id.ts'
import { joinAnd } from '../builder-words.ts'
import { member, type Path, type Step } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { IdField } from './id-field.tsx'
import { Labelled } from './labelled.tsx'

type Action = Record<string, unknown>

const STYLE_KEYS = {
    primary: 'main',
    default: 'plain',
    danger: 'danger'
} as const satisfies Record<(typeof ACTION_STYLES)[number], string>

export interface SectionForm {
    action: Action
    document: unknown
    published: unknown
    canEdit: boolean
    /** What is wrong at the field of the action named by `path`. */
    found: (path: Path) => Located[]
    /** Writes `value` at the field of the action named by `path`. */
    put: (path: Path, value: unknown, kind?: 'typing' | 'choice') => void
}

/**
 * What an emptied field is written as: nothing at all, unless the published action has it there and empty, so
 * that a field filled and emptied again leaves nothing changed.
 */
export function emptied(action: Action, published: unknown, path: readonly string[]) {
    const live: unknown = actionsOf(published).find((each) => each.id === action.id)
    const was = path.reduce(member, live)

    return was === '' || was === null ? was : undefined
}

/** The fields here that say what is wrong with them. */
const SAYS = ['label', 'id', 'description']

const UNREAD_KEYS = {
    rules: 'action.unreadRules',
    cards: 'action.unreadCards',
    routes: 'action.unreadRoutes'
} as const

/** One of what names an action, in the words of the page. */
function nameOfReferrer(referrer: Referrer & { kind: 'rule' | 'card' | 'route' }, t: TFunction<'build'>) {
    if (referrer.kind === 'rule') {
        return t('action.basics.idNameRule', { name: referrer.name || t('action.unnamed') })
    }
    if (referrer.kind === 'route') {
        return t('action.basics.idNameRoute', { name: referrer.name || t('action.unnamed') })
    }
    const channel = referrer.channel ? t('action.cardChannel', { channel: referrer.channel }) : ''
    const types = referrer.types?.length ? t('action.cardTypes', { types: joinAnd(referrer.types, t) }) : ''

    return t('action.basics.idNameCard', {
        event: referrer.event ?? t('action.cardFallback'),
        channel,
        types
    })
}

/** Why the id stays, in the words of the page. */
function heldWord(held: IdHeld | undefined, t: TFunction<'build'>) {
    if (!held) return undefined
    if (held.key === 'idHeldNamed') {
        const names = capital(
            joinAnd(
                held.names.map((each) => nameOfReferrer(each, t)),
                t
            )
        )

        return t(held.one ? 'action.basics.idHeldNamedOne' : 'action.basics.idHeldNamedMany', { names })
    }
    if (held.key === 'idHeldUnread') {
        const names = capital(
            joinAnd(
                held.unread.map((each) => t(UNREAD_KEYS[each])),
                t
            )
        )

        return t('action.basics.idHeldUnread', { names })
    }

    return t('action.basics.idHeldPublished')
}

const ID_PROBLEM_KEYS = {
    idFormat: 'action.basics.idFormat',
    idReserved: 'action.basics.idReserved',
    idTaken: 'action.basics.idTaken',
    idPublished: 'action.basics.idPublished'
} as const satisfies Record<IdProblem['key'], string>

/** Why the id cannot be, in the words of the page. */
function problemWord(problem: IdProblem | undefined, t: TFunction<'build'>) {
    if (!problem) return undefined
    if (problem.key === 'idReserved') return t('action.basics.idReserved', { id: problem.values.id })

    return t(ID_PROBLEM_KEYS[problem.key])
}

export function saidByBasics(path: readonly Step[]) {
    return path.length === 1 && SAYS.includes(String(path[0]))
}

export function Basics({ action, document, published, canEdit, found, put }: SectionForm) {
    const { t } = useTranslation('build')
    const styles = useId()
    const style = String(action.style ?? 'default')

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            <Labelled label={t('action.basics.label')} found={found(['label'])}>
                {(tied) => (
                    <input
                        {...tied}
                        className="input"
                        value={String(action.label ?? '')}
                        maxLength={60}
                        onChange={(event) => put(['label'], event.target.value)}
                    />
                )}
            </Labelled>
            <IdField
                id={String(action.id ?? '')}
                held={heldWord(idHeld(action, document, published), t)}
                help={t('action.basics.idHelp')}
                found={found(['id'])}
                problemOf={(typed) => problemWord(idProblem(typed, action, document, published), t)}
                write={(typed) => put(['id'], typed, 'choice')}
            />
            <Labelled
                label={t('action.basics.description')}
                help={t('action.basics.descriptionHelp')}
                found={found(['description'])}
            >
                {(tied) => (
                    <textarea
                        {...tied}
                        className="input"
                        rows={2}
                        maxLength={300}
                        value={String(action.description ?? '')}
                        onChange={(event) =>
                            put(
                                ['description'],
                                event.target.value || emptied(action, published, ['description'])
                            )
                        }
                    />
                )}
            </Labelled>
            <fieldset className="control">
                <legend className="label">{t('action.basics.style')}</legend>
                <div className="choices">
                    {ACTION_STYLES.map((each) => (
                        <label key={each} className="check">
                            <input
                                type="radio"
                                name={styles}
                                checked={style === each}
                                onChange={() => put(['style'], each, 'choice')}
                            />
                            {t(`action.basics.${STYLE_KEYS[each]}`)}
                        </label>
                    ))}
                </div>
                <p className="help">{t('action.basics.styleHelp')}</p>
            </fieldset>
        </fieldset>
    )
}
