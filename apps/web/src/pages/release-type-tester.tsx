// SPDX-License-Identifier: Apache-2.0
// Tags tried on a release type (04 §8.2): one typed by hand and those of the project's latest releases, with
// whether this type takes each and the version read. The server answers with what announcing asks, by the
// draft as it is saved; nothing is matched here.

import { Button, Note, Stamp } from '@grantgate/ui'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, retryUnlessRefused, type TagVersion, type TestedTag } from '../api.ts'
import { joinAnd } from '../builder-words.ts'
import { member, strings } from '../draft-document.ts'
import { arrivalsOf, typeName } from '../release-type-facts.ts'
import { ErrorNote } from '../ui.tsx'
import { useBuilder } from './configure.tsx'

type Item = Record<string, unknown>

/** As many as the tester takes at once. */
const MAX_TAGS = 50
/** As long as the server reads a tag to say that it is too long. */
const MAX_TAG = 1024
/** How many of the latest releases are listed before the rest are asked for. */
const SHOWN = 8

/** While another test runs, the server asks for a short wait: that is waited, and a longer one is said. */
const busy = (error: unknown): error is ApiError => error instanceof ApiError && error.status === 429
const retry = (failures: number, error: unknown) =>
    busy(error) ? failures < 3 && (error.retryAfter ?? 5) <= 5 : retryUnlessRefused(failures, error)
const retryDelay = (failures: number, error: unknown) =>
    busy(error) ? (error.retryAfter ?? 5) * 1000 : Math.min(1000 * 2 ** failures, 30_000)

/** The reasons a type gives that are said in the page's words; any other is the server's. */
const REASONS = {
    'release.no_matching_type': 'releaseTypes.noMatch',
    'release.version_unreadable': 'releaseTypes.noVersionRead',
    'release.source_not_accepted': 'releaseTypes.notThisWay'
} as const

/** What announcing comes to: taken by this type, not taken by it, or refused for every type. */
type Verdict = 'takes' | 'not' | 'refused'
const STAMPS = {
    takes: ['pass', 'pass'],
    not: ['quiet', 'stop'],
    refused: ['fail', 'fail']
} as const satisfies Record<Verdict, unknown>

const versionParts = (version: TagVersion, captures: Record<string, string> = {}) =>
    [
        version.raw,
        ...(['major', 'minor', 'patch'] as const).flatMap((part) =>
            version[part] === undefined ? [] : [`${part} ${version[part]}`]
        ),
        ...(version.prerelease.length ? [`prerelease ${version.prerelease.join('.')}`] : []),
        ...(version.build.length ? [`build ${version.build.join('.')}`] : []),
        ...('value' in captures ? [`value ${captures.value}`] : [])
    ].join(' · ')

export function TagTester({ type }: { type: Item }) {
    const { t } = useTranslation('build')
    const { project, client, organization, saved } = useBuilder()
    const [typed, setTyped] = useState('')
    const [tried, setTried] = useState('')
    const [all, setAll] = useState(false)
    const heading = useId()
    const box = useId()
    const id = typeof type.id === 'string' ? type.id : ''
    const releases = useQuery({
        queryKey: ['releases', organization, project, 'tried-tags'],
        queryFn: () => client.releases(project, {})
    })
    const listed = [
        ...new Set(
            (releases.data?.items ?? []).map((each) => each.tag).filter((tag) => tag.length <= MAX_TAG)
        )
    ]
    // A typed tag takes one of the places only where it is not among them.
    const recent = tried && !listed.includes(tried) ? listed.slice(0, MAX_TAGS - 1) : listed
    const tags = [...new Set([...(tried ? [tried] : []), ...recent])]
    // A type that only people make releases of is asked about as one made by hand, which names its type.
    const manual = arrivalsOf(type) === 'manual'
    const kind = manual ? 'manual' : 'api'
    const test = useQuery({
        queryKey: ['tag-test', organization, project, saved?.version, kind, id, tags],
        queryFn: () =>
            client.testTags(project, {
                tags,
                config: saved?.draft ? 'draft' : 'published',
                source: { kind },
                ...(manual && id && { type: id })
            }),
        enabled: saved !== undefined && releases.isFetched && tags.length > 0,
        placeholderData: keepPreviousData,
        staleTime: Number.POSITIVE_INFINITY,
        retry,
        retryDelay
    })

    const name = typeName(type, t('releaseTypes.unnamed'))
    // As they are written: the server matches them so.
    const branches = strings(member(member(type, 'matching'), 'branches'))
    /** What the server answers of a tag, what this type makes of it by itself, and what that comes to. */
    const readOf = (result: TestedTag | undefined) => {
        const own = result?.types.find((each) => each.type === id)
        if (!result || !own) return undefined
        // A type that cannot be read refuses the tag for all; else one that refuses it too says why itself.
        const refused = result.refusal && (!own.refusal || result.refusal.code === 'release.invalid_pattern')
        const verdict: Verdict = refused ? 'refused' : result.type === id ? 'takes' : 'not'

        return { own, verdict, refusal: result.refusal }
    }
    type Read = NonNullable<ReturnType<typeof readOf>>
    const results = new Map(test.data?.results.map((result) => [result.tag, result]))
    const rows = recent.map((tag) => ({ tag, read: readOf(results.get(tag)) }))
    const judged = rows.flatMap(({ tag, read }) => (read ? [{ tag, read }] : []))
    const typedRead = readOf(results.get(tried))
    /** Why this type by itself does not take a tag. */
    const ownWhy = ({ own }: Read) => {
        const words = own.refusal && REASONS[own.refusal.code as keyof typeof REASONS]

        return words ? t(words) : own.refusal?.message
    }
    /** Why a row is not taken: what the answer refuses it for, else what this type makes of it. */
    const why = (read: Read) => (read.verdict === 'refused' ? read.refusal?.message : ownWhy(read))
    const behind = saved === undefined || test.isPlaceholderData
    const failure = test.error
    const errors = member(failure instanceof ApiError ? failure.body : undefined, 'errors')
    const broken =
        failure instanceof ApiError && failure.code === 'config.invalid' && Array.isArray(errors)
            ? String(member(errors[0], 'message') ?? failure.message)
            : undefined
    const give = () => setTried(typed.trim().slice(0, MAX_TAG))

    return (
        <section className="tagtest" aria-labelledby={heading}>
            <h2 className="h" id={heading}>
                {t('releaseTypes.tryTitle')}
            </h2>
            <div className="control">
                <label className="label" htmlFor={box}>
                    {t('releaseTypes.tryTag')}
                </label>
                <input
                    id={box}
                    className="input input--code"
                    value={typed}
                    maxLength={MAX_TAG}
                    spellCheck={false}
                    autoCapitalize="off"
                    onChange={(event) => setTyped(event.target.value)}
                    onBlur={give}
                    onKeyDown={(event) => event.key === 'Enter' && give()}
                />
            </div>
            {tried && (
                <div role="status" className="tagtest__typed">
                    {typedRead && (
                        <>
                            <p className="tagtest__line">
                                <Stamp
                                    tone={STAMPS[typedRead.verdict][0]}
                                    glyph={STAMPS[typedRead.verdict][1]}
                                >
                                    {typedRead.verdict === 'takes'
                                        ? t('releaseTypes.takes', { name })
                                        : typedRead.verdict === 'not'
                                          ? t('releaseTypes.takesNot', { name })
                                          : t('releaseTypes.refused')}
                                </Stamp>
                                <code>{tried}</code>
                            </p>
                            {!typedRead.own.refusal && typedRead.own.version && (
                                <p>
                                    {t('releaseTypes.versionIs', {
                                        version: versionParts(typedRead.own.version, typedRead.own.captures)
                                    })}
                                </p>
                            )}
                            {/* The answer first; what this type alone would say comes after it. */}
                            {typedRead.verdict === 'refused' && <p>{typedRead.refusal?.message}</p>}
                            {typedRead.own.refusal && <p>{ownWhy(typedRead)}</p>}
                        </>
                    )}
                </div>
            )}
            {branches.length > 0 && (typedRead || judged.length > 0) && (
                <p className="soft">
                    {t('releaseTypes.branchNotTried', { name, branches: joinAnd(branches, t) })}
                </p>
            )}
            {test.data?.warning && <p className="soft">{test.data.warning}</p>}
            {broken !== undefined ? (
                <Note tone="error" title={t('releaseTypes.broken')}>
                    <p>{broken}</p>
                </Note>
            ) : (
                <ErrorNote error={failure ?? releases.error}>
                    <button
                        type="button"
                        className="underline"
                        onClick={() => void (releases.error ? releases.refetch() : test.refetch())}
                    >
                        {t('actions.tryAgain')}
                    </button>
                </ErrorNote>
            )}
            {!failure && behind && tags.length > 0 && (
                <p className="soft" role="status">
                    {t(saved ? 'releaseTypes.trying' : 'releaseTypes.tryAfterSave')}
                </p>
            )}
            {releases.data && recent.length === 0 && <p className="soft">{t('releaseTypes.noReleases')}</p>}
            {judged.length > 0 && (
                <>
                    <p>
                        {t('releaseTypes.takenOfLast', {
                            name,
                            count: judged.filter(({ read }) => read.verdict === 'takes').length,
                            total: judged.length
                        })}
                    </p>
                    <table className="ledger">
                        <thead>
                            <tr>
                                <th scope="col">{t('releaseTypes.tag')}</th>
                                <th scope="col">{t('releaseTypes.taken')}</th>
                                <th scope="col">{t('releaseTypes.versionColumn')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {(all ? judged : judged.slice(0, SHOWN)).map(({ tag, read }) => {
                                // Refused is a no here too; the next cell says why.
                                const open = read.verdict === 'takes'
                                const [tone, glyph] = STAMPS[open ? 'takes' : 'not']

                                return (
                                    <tr key={tag}>
                                        <th scope="row">
                                            <span className="ledger__free">{tag}</span>
                                        </th>
                                        <td data-label={t('releaseTypes.taken')}>
                                            <Stamp tone={tone} glyph={glyph}>
                                                {t(open ? 'releaseTypes.yes' : 'releaseTypes.no')}
                                            </Stamp>
                                        </td>
                                        <td data-label={t('releaseTypes.versionColumn')}>
                                            {open ? read.own.version?.raw : why(read)}
                                        </td>
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                    {!all && judged.length > SHOWN && (
                        <Button size="s" onClick={() => setAll(true)}>
                            {t('releaseTypes.showAll', { count: judged.length })}
                        </Button>
                    )}
                </>
            )}
            <p className="help">{t('releaseTypes.tryHelp')}</p>
        </section>
    )
}
