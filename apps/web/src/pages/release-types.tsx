// SPDX-License-Identifier: Apache-2.0
// The release types of a project (04 §8): which tags each takes and how they arrive, and the way to make,
// copy and remove them. Their order decides nothing about which type takes a tag, so none is moved here.

import { LIMITS } from '@grantgate/config-model'
import { Button, ErrorIcon, PlusIcon, ReleaseTypesIcon, WarnIcon } from '@grantgate/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { Dialog } from '../dialog.tsx'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { HelpButton } from '../help-button.tsx'
import {
    arrivalsOf,
    duplicatedType,
    type TypeUse,
    tagPatternOf,
    typeChange,
    typeItems,
    typeName,
    typeUses,
    typeUsesUnread
} from '../release-type-facts.ts'
import { type Builder, useBuilder } from './configure.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { NewReleaseType } from './release-type-new.tsx'

type Item = Record<string, unknown>

/** Said where the draft holds something else than a list of release types, as the JSON page may leave it. */
export const UnreadableTypes = () => {
    const { t } = useTranslation('build')

    return (
        <p role="alert" className="fault">
            <ErrorIcon />
            <span>{t('releaseTypes.unreadable')}</span>
        </p>
    )
}

export function ProjectReleaseTypes() {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { project, document: draft, published, canEdit, edit } = builder
    const types = typeItems(draft)
    const written = member(draft, 'releaseTypes')
    // Written as something else, on the JSON page: not to be shown as no release types.
    const unreadable = written !== undefined && !isItemList(written)
    const [removing, setRemoving] = useState<string | null>(null)
    const [adding, setAdding] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()
    const list = useRef<HTMLUListElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const focusNext = useFocusNext()
    const navigate = useNavigate()
    const full = types.length >= LIMITS.releaseTypes

    const change = (path: Parameters<Builder['edit']>[0], value: unknown) => {
        setRefused(edit(path, value, 'choice'))
    }
    const remove = (key: string) => {
        const at = types.findIndex((type) => keyOf(type) === key)
        // The button that is in its place then, or in the last one's; the heading where none is left.
        focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? heading.current
        })
        change(['releaseTypes', { key }], undefined)
    }
    const duplicate = (at: number) => {
        const next = duplicatedType(types, at, typeItems(published))
        if (next) change(['releaseTypes'], next)
    }
    const doomed = types.find((type) => keyOf(type) === removing)
    const add = canEdit && !unreadable && !full && (
        <Button variant="main" className="edits" onClick={() => setAdding(true)}>
            <PlusIcon />
            {t('releaseTypes.new')}
        </Button>
    )

    return (
        <div className="space-y-4" data-help="releaseTypes">
            <div className="toolbar">
                <div className="helphead">
                    <h1 className="title" ref={heading} tabIndex={-1}>
                        {t('releaseTypes.title')}
                    </h1>
                    <HelpButton topic="releaseTypes" name={t('releaseTypes.title')} />
                </div>
                {add}
            </div>
            <p className="lede">{t('releaseTypes.lede')}</p>
            {canEdit && <p className="soft phone-only">{t('releaseTypes.phoneOnly')}</p>}
            {canEdit && full && (
                <p className="soft edits">{t('releaseTypes.max', { count: LIMITS.releaseTypes })}</p>
            )}
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            {unreadable ? (
                <UnreadableTypes />
            ) : types.length === 0 ? (
                <div className="empty">
                    <span className="empty__line" aria-hidden="true">
                        <ReleaseTypesIcon />
                    </span>
                    <h2 className="h">{t('releaseTypes.emptyTitle')}</h2>
                    <p>{t('releaseTypes.emptyBody')}</p>
                    {add}
                </div>
            ) : (
                <ul className="actrows" ref={list}>
                    {types.map((type, at) => {
                        const key = keyOf(type) as string
                        const name = typeName(type, t('releaseTypes.unnamed'))

                        return (
                            <li key={key} data-key={key} className="actrow">
                                <Row builder={builder} type={type} />
                                {canEdit && (
                                    <span className="actrow__do edits">
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            disabled={full}
                                            aria-label={t('releaseTypes.duplicateLabel', { name })}
                                            onClick={() => duplicate(at)}
                                        >
                                            {t('releaseTypes.duplicate')}
                                        </Button>
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            data-remove
                                            aria-label={t('releaseTypes.removeLabel', { name })}
                                            onClick={() => setRemoving(key)}
                                        >
                                            {t('releaseTypes.remove')}
                                        </Button>
                                    </span>
                                )}
                            </li>
                        )
                    })}
                </ul>
            )}
            {adding && !unreadable && (
                <NewReleaseType
                    builder={builder}
                    onClose={() => setAdding(false)}
                    onMade={(id) => {
                        // Closed first, so that a second press of Create has nothing to land on.
                        setAdding(false)
                        void navigate({
                            to: '/projects/$project/configure/release-types/$type',
                            params: { project, type: id }
                        })
                    }}
                />
            )}
            {doomed && (
                <Remove
                    builder={builder}
                    type={doomed}
                    onClose={() => setRemoving(null)}
                    onRemove={() => {
                        setRemoving(null)
                        remove(removing as string)
                    }}
                />
            )}
        </div>
    )
}

/** Its name, what differs or is wrong, which tags it takes and how they come in. */
function Row({ builder, type }: { builder: Builder; type: Item }) {
    const { t } = useTranslation('build')
    const key = keyOf(type) as string
    const found = issuesAt(builder.issues, ['releaseTypes', { key }])
    const errors = found.filter((issue) => issue.severity === 'error').length
    const warnings = found.length - errors
    const change = typeChange(type, builder.published)
    const twin = typeItems(builder.document).some((each) => keyOf(each) !== key && each.id === type.id)
    const name = typeName(type, t('releaseTypes.unnamed'))

    return (
        <div className="actrow__what">
            <div className="actrow__name">
                <h2 className="h">
                    {typeof type.id === 'string' && type.id !== '' ? (
                        <Link
                            to="/projects/$project/configure/release-types/$type"
                            params={{ project: builder.project, type: type.id }}
                            // Two of one id, as a merge may leave: the key says which was pressed.
                            search={twin ? { at: key } : {}}
                        >
                            {name}
                        </Link>
                    ) : (
                        name
                    )}
                </h2>
                {change && (
                    <span className="chip chip--off">
                        {change === 'new' ? t('releaseTypes.newChip') : t('releaseTypes.changedChip')}
                    </span>
                )}
                {errors > 0 && (
                    <span className="fault">
                        <ErrorIcon />
                        <span>{t('releaseTypes.toFix', { count: errors })}</span>
                    </span>
                )}
                {warnings > 0 && (
                    <span className="actrow__care">
                        <WarnIcon />
                        {t('draft.warning', { count: warnings })}
                    </span>
                )}
            </div>
            <p className="actrow__says">
                <TypeSentence type={type} />
            </p>
        </div>
    )
}

const ARRIVE = {
    both: 'releaseTypes.arriveBoth',
    api: 'releaseTypes.arriveApi',
    manual: 'releaseTypes.arriveManual',
    none: 'releaseTypes.arriveNone'
} as const

/** Which tags are its releases, and how one comes in: the list says it, and so does its own page. */
export function TypeSentence({ type }: { type: Item }) {
    const { t } = useTranslation('build')
    const pattern = tagPatternOf(type)

    return (
        <>
            {pattern ? (
                <Trans
                    i18nKey={pattern.syntax === 'regex' ? 'releaseTypes.tagsRegex' : 'releaseTypes.tagsGlob'}
                    ns="build"
                    values={{ pattern: <code key="pattern">{pattern.value}</code> }}
                />
            ) : (
                t('releaseTypes.tagsNone')
            )}{' '}
            {t(ARRIVE[arrivalsOf(type)])}
        </>
    )
}

function UseLine({ use }: { use: TypeUse }) {
    const { t } = useTranslation('build')
    const { project } = useBuilder()
    const link = 'underline'

    if (use.kind === 'card') {
        return use.event ? (
            <Trans
                i18nKey="releaseTypes.usedCard"
                ns="build"
                values={{ event: <code key="event">{use.event}</code> }}
            />
        ) : (
            t('releaseTypes.usedCardAny')
        )
    }
    const values =
        use.kind === 'rule'
            ? { rule: <b key="rule">{use.name || t('releaseTypes.unnamed')}</b> }
            : {
                  action: <b key="action">{use.action || t('releaseTypes.unnamed')}</b>,
                  ...(use.kind === 'input' && {
                      input: <b key="input">{use.input || t('releaseTypes.unnamed')}</b>
                  })
              }
    const words = (
        <Trans
            i18nKey={
                use.kind === 'rule'
                    ? 'releaseTypes.usedRule'
                    : use.kind === 'input'
                      ? 'releaseTypes.usedInput'
                      : 'releaseTypes.usedAction'
            }
            ns="build"
            values={values}
        />
    )
    if (typeof use.id !== 'string' || !use.id) return words

    return use.kind === 'rule' ? (
        <Link
            to="/projects/$project/configure/rules/$rule"
            params={{ project, rule: use.id }}
            className={link}
        >
            {words}
        </Link>
    ) : (
        <Link
            to="/projects/$project/configure/actions/$action"
            params={{ project, action: use.id }}
            search={{ section: use.kind === 'input' ? 'inputs' : 'availability' }}
            className={link}
        >
            {words}
        </Link>
    )
}

/** Nothing that something else names is removed: what names it is said instead (D-04.7). */
function Remove({
    builder,
    type,
    onRemove,
    onClose
}: {
    builder: Builder
    type: Item
    onRemove: () => void
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    const key = keyOf(type)
    const types = typeItems(builder.document)
    const name = typeName(type, t('releaseTypes.unnamed'))
    // A merge may leave two of one id: what names it keeps naming the one that stays.
    const twin = types.some((each) => each.id === type.id && keyOf(each) !== key)
    // Nothing can name one without an id.
    const named = twin || typeof type.id !== 'string' || !type.id ? null : type.id
    const uses = named ? typeUses(builder.document, named) : []
    const unread = named !== null && typeUsesUnread(builder.document)

    if (uses.length || unread) {
        return (
            <Dialog
                title={t(uses.length ? 'releaseTypes.usedTitle' : 'releaseTypes.mayUseTitle', { name })}
                onClose={onClose}
                actions={
                    <Button variant="main" onClick={onClose}>
                        {t('releaseTypes.close')}
                    </Button>
                }
            >
                <ul>
                    {uses.map((use, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: two rules may have one name, and the list only is read
                        <li key={at}>
                            <UseLine use={use} />
                        </li>
                    ))}
                </ul>
                <p>
                    {unread && <>{t('releaseTypes.unread')} </>}
                    {uses.length > 0 && t('releaseTypes.takeOutFirst')}{' '}
                    <Link to="/projects/$project" params={{ project: builder.project }} className="underline">
                        {t('releaseTypes.openJson')}
                    </Link>
                </p>
            </Dialog>
        )
    }

    return (
        <Dialog
            title={t('releaseTypes.removeTitle', { name })}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('releaseTypes.cancel')}</Button>
                    <Button variant="danger-main" disabled={!builder.canEdit} onClick={onRemove}>
                        {t('releaseTypes.remove')}
                    </Button>
                </>
            }
        >
            <p>{t('releaseTypes.removeBody')}</p>
            {twin && <p>{t('releaseTypes.removeTwin')}</p>}
            {types.length === 1 && <p>{t('releaseTypes.removeLast')}</p>}
        </Dialog>
    )
}
