// SPDX-License-Identifier: Apache-2.0
// One release type (04 §8): what it is as a sentence, then what it is made of. One part a section.

import { slug } from '@grantgate/config-model'
import { ErrorIcon } from '@grantgate/ui'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { emptied } from '../action-facts.ts'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { HelpButton } from '../help-button.tsx'
import { NAME_LENGTH, typeItems, typeName, typeUses, typeUsesUnread } from '../release-type-facts.ts'
import { useBuilder } from './configure.tsx'
import { readAt, useFollowed } from './follow.ts'
import { IdField } from './id-field.tsx'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'
import { Fields } from './release-type-fields.tsx'
import { Lifecycle, LifeSentence } from './release-type-life.tsx'
import { Arrival, Tags, Version } from './release-type-tags.tsx'
import { TagTester } from './release-type-tester.tsx'
import { TypeSentence, UnreadableTypes } from './release-types.tsx'

const ROUTE = '/projects/$project/configure/release-types/$type'
type Item = Record<string, unknown>

/** The members of a type that have a field here, which says what is wrong with it. */
const FIELDS = [
    'id',
    'name',
    'description',
    'detection',
    'matching',
    'version',
    'fields',
    'lifecycle',
    'enrich'
]

export function ProjectReleaseType() {
    const { t } = useTranslation('build')
    const { project, document: draft, canEdit } = useBuilder()
    const { type: id } = useParams({ from: ROUTE })
    const { at } = readAt(useSearch({ from: ROUTE }))
    const navigate = useNavigate({ from: ROUTE })
    const { item, alike, first, gone } = useFollowed(typeItems(draft), id, at, (now, key) => {
        void navigate({
            params: { project, type: now },
            search: readAt({ at: key }),
            // The same type under its new id: nothing on the page is left behind.
            ignoreBlocker: true,
            replace: true,
            resetScroll: false
        })
    })

    const written = member(draft, 'releaseTypes')
    if (written !== undefined && !isItemList(written)) {
        return (
            <div className="space-y-4">
                <h1 className="title">{t('releaseTypes.typeTitle')}</h1>
                <UnreadableTypes />
            </div>
        )
    }

    if (!item) {
        return (
            <div className="space-y-4">
                <h1 className="title">{t('releaseTypes.noSuch')}</h1>
                <p role={gone ? 'alert' : undefined}>
                    {gone
                        ? t('releaseTypes.gone')
                        : t(canEdit ? 'releaseTypes.notInDraft' : 'releaseTypes.notInConfig')}
                </p>
                <Link
                    to="/projects/$project/configure/release-types"
                    params={{ project }}
                    className="underline"
                >
                    {t('releaseTypes.back')}
                </Link>
            </div>
        )
    }

    // Its own for each type: nothing of one that was shown goes on to the next.
    return <Page key={keyOf(item)} type={item} alike={alike} first={first} />
}

/** Said in place of a field whose value is of another kind than the field writes. */
export function Unwritable({ what }: { what: string }) {
    const { t } = useTranslation('build')

    return (
        <p className="fault">
            <ErrorIcon />
            <span>{t('releaseTypes.unwritable', { what })}</span>
        </p>
    )
}

function Page({ type, alike, first }: { type: Item; alike: number; first: boolean }) {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { document: draft, published, canEdit, issues, edit, drops } = builder
    const [refused, setRefused] = useState<DraftWord>()
    const key = keyOf(type) as string
    const text = (value: unknown) => (typeof value === 'string' ? value : '')
    const writable = (value: unknown) => value === undefined || typeof value === 'string'
    const put = (path: Path, value: unknown, kind: 'typing' | 'choice' = 'typing') =>
        setRefused(edit(['releaseTypes', { key }, ...path], value, kind))
    const found = (...path: string[]) => issuesAt(issues, ['releaseTypes', { key }, ...path])
    const live = typeItems(published).find((each) => each.id === type.id)
    const form = { type, live, found, put }
    const listed = found().filter((issue) => !FIELDS.includes(String(issue.at[2])))
    const twin = typeItems(draft).some((each) => keyOf(each) !== key && each.id === type.id)
    // What goes by the id stays with the other of two that have it.
    const goneBy = !twin && typeof type.id === 'string' && type.id !== ''
    const held = !goneBy
        ? undefined
        : live
          ? t('releaseTypes.idStays')
          : typeUses(draft, type.id as string).length > 0 || typeUsesUnread(draft)
            ? t('releaseTypes.idNamed')
            : undefined

    return (
        <div className="space-y-4 rtype" data-help="releaseTypes">
            <div className="toolbar">
                <h1 className="title">{typeName(type, t('releaseTypes.unnamed'))}</h1>
            </div>
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            {canEdit && <p className="soft phone-only">{t('releaseTypes.typePhoneOnly')}</p>}
            {alike > 1 && (
                <p role="status" className="soft">
                    {t(first ? 'releaseTypes.alikeFirst' : 'releaseTypes.alikeOther', { count: alike })}
                </p>
            )}
            <p className="sentence">
                <TypeSentence type={type} />
            </p>
            <p className="soft">
                <LifeSentence type={type} />
            </p>
            {listed.length > 0 && <Problems found={listed} />}
            {/* The form is left out on a narrow screen, and what its fields say is wrong with it. */}
            <div className="phone-only">
                <Problems found={found().filter((issue) => FIELDS.includes(String(issue.at[2])))} />
            </div>
            <div className="ruleform edits">
                <fieldset className="ruleform__part" disabled={!canEdit}>
                    {writable(type.name) ? (
                        <Labelled label={t('releaseTypes.name')} found={found('name')}>
                            {(tied) => (
                                <input
                                    {...tied}
                                    className="input"
                                    value={text(type.name)}
                                    maxLength={NAME_LENGTH}
                                    onChange={(event) => put(['name'], event.target.value)}
                                />
                            )}
                        </Labelled>
                    ) : (
                        <Unwritable what={t('releaseTypes.name')} />
                    )}
                    <IdField
                        id={text(type.id)}
                        held={held}
                        help={t('releaseTypes.idHelp')}
                        found={found('id')}
                        problemOf={(typed) => {
                            if (!slug.safeParse(typed).success) return t('releaseTypes.idBad')
                            const taken = (each: Item) => each.id === typed && keyOf(each) !== key
                            if (typeItems(draft).some(taken)) return t('releaseTypes.idTaken')
                            return typeItems(published).some(taken)
                                ? t('releaseTypes.idPublished')
                                : undefined
                        }}
                        write={(typed) => put(['id'], typed, 'choice')}
                    />
                    {writable(type.description) ? (
                        <Labelled
                            label={t('releaseTypes.description')}
                            help={t('releaseTypes.descriptionHelp')}
                            found={found('description')}
                        >
                            {(tied) => (
                                <textarea
                                    {...tied}
                                    className="input"
                                    rows={2}
                                    maxLength={500}
                                    value={text(type.description)}
                                    onChange={(event) =>
                                        put(
                                            ['description'],
                                            event.target.value || emptied(live, 'description')
                                        )
                                    }
                                />
                            )}
                        </Labelled>
                    ) : (
                        <Unwritable what={t('releaseTypes.description')} />
                    )}
                </fieldset>
                {/* What a box holds of its own starts over where what was not saved is dropped. */}
                <fieldset key={drops} className="ruleform__part" disabled={!canEdit}>
                    <div className="ruleform__part" data-help="releaseType.detection.sources">
                        <div className="helphead">
                            <h2 className="h">{t('releaseTypes.arrivalTitle')}</h2>
                            <HelpButton
                                topic="releaseType.detection.sources"
                                name={t('releaseTypes.arrivalTitle')}
                            />
                        </div>
                        <Arrival {...form} />
                    </div>
                    <div className="ruleform__part" data-help="releaseType.matching.tagPattern">
                        <div className="helphead">
                            <h2 className="h">{t('releaseTypes.tags')}</h2>
                            <HelpButton
                                topic="releaseType.matching.tagPattern"
                                name={t('releaseTypes.tags')}
                            />
                        </div>
                        <Tags {...form} />
                    </div>
                    <div className="ruleform__part" data-help="releaseType.version.scheme">
                        <div className="helphead">
                            <h2 className="h">{t('releaseTypes.version')}</h2>
                            <HelpButton topic="releaseType.version.scheme" name={t('releaseTypes.version')} />
                        </div>
                        <Version {...form} />
                    </div>
                </fieldset>
                {/* A row opens for who only reads too: what is in it is what cannot be changed. */}
                <div key={`fields-${drops}`} className="ruleform__part" data-help="releaseType.fields">
                    <div className="helphead">
                        <h2 className="h">{t('releaseTypes.fields')}</h2>
                        <HelpButton topic="releaseType.fields" name={t('releaseTypes.fields')} />
                    </div>
                    <Fields {...form} />
                </div>
                <fieldset
                    key={`life-${drops}`}
                    className="ruleform__part"
                    data-help="releaseType.lifecycle"
                    disabled={!canEdit}
                >
                    <div className="helphead">
                        <h2 className="h">{t('releaseTypes.life')}</h2>
                        <HelpButton topic="releaseType.lifecycle" name={t('releaseTypes.life')} />
                    </div>
                    <Lifecycle {...form} />
                </fieldset>
            </div>
            {/* Asked of the server, which answers only who may configure the project. */}
            {canEdit && <TagTester type={type} />}
        </div>
    )
}
