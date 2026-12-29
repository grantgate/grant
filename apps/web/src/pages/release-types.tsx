// SPDX-License-Identifier: Apache-2.0
// The release types of a project (04 §8): which tags each takes and how they arrive. Their order decides
// nothing about which type takes a tag, so none is moved here.

import { ErrorIcon, ReleaseTypesIcon, WarnIcon } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { Trans, useTranslation } from 'react-i18next'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { arrivalsOf, tagPatternOf, typeChange, typeItems, typeName } from '../release-type-facts.ts'
import { type Builder, useBuilder } from './configure.tsx'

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
    const { document: draft } = builder
    const types = typeItems(draft)
    const written = member(draft, 'releaseTypes')
    // Written as something else, on the JSON page: not to be shown as no release types.
    const unreadable = written !== undefined && !isItemList(written)

    return (
        <div className="space-y-4">
            <div className="toolbar">
                <h1 className="title">{t('releaseTypes.title')}</h1>
            </div>
            <p className="lede">{t('releaseTypes.lede')}</p>
            {unreadable ? (
                <UnreadableTypes />
            ) : types.length === 0 ? (
                <div className="empty">
                    <span className="empty__line" aria-hidden="true">
                        <ReleaseTypesIcon />
                    </span>
                    <h2 className="h">{t('releaseTypes.emptyTitle')}</h2>
                    <p>{t('releaseTypes.emptyBody')}</p>
                </div>
            ) : (
                <ul className="actrows">
                    {types.map((type) => (
                        <li key={keyOf(type)} className="actrow">
                            <Row builder={builder} type={type} />
                        </li>
                    ))}
                </ul>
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
