// SPDX-License-Identifier: Apache-2.0
// Tags tried on a release type (04 §8.2): one typed by hand and those of the project's latest releases, with
// whether this type takes each, the version read and which other type takes it too. The server answers with
// what announcing asks, by the draft as it is saved; no tag is matched here. The test names no branch, so what
// a branch would change is worked out from the types' branch lists (`tagVerdict`) and said.

import type { ConfigIssue } from '@grantgate/config-model'
import { Button, Note, Stamp, WarnIcon } from '@grantgate/ui'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, retryUnlessRefused, type TagVersion, type TestedTag } from '../api.ts'
import { joinAnd } from '../builder-words.ts'
import { member, strings } from '../draft-document.ts'
import { arrivalsOf, typeItems, typeName } from '../release-type-facts.ts'
import { Finding, kept } from '../said.tsx'
import { type BranchSplit, tagVerdict, type Verdict } from '../tag-verdict.ts'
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

const STAMPS = {
    takes: ['pass', 'pass'],
    not: ['quiet', 'stop'],
    refused: ['fail', 'fail'],
    depends: ['wait', 'wait']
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
    const { project, client, organization, saved, document } = useBuilder()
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
    // Each tag once, with every type that has a release of it.
    const latest = new Map<string, Set<string>>()
    for (const each of releases.data?.items ?? []) {
        if (each.tag.length <= MAX_TAG)
            latest.set(each.tag, (latest.get(each.tag) ?? new Set()).add(each.type))
    }
    // As many as the list of releases gives at once, which is as many as the tester takes.
    const listed = [...latest.keys()]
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

    const named = (of: string) => {
        const other = typeItems(document).find((each) => each.id === of)
        return other ? typeName(other, t('releaseTypes.unnamed')) : of
    }
    const name = typeName(type, t('releaseTypes.unnamed'))
    // As they are written: the server matches them so.
    const branchesOf = (of: string) => {
        const other = typeItems(document).find((each) => each.id === of)
        return strings(member(member(other, 'matching'), 'branches'))
    }
    /** What the server answers of a tag, what this type makes of it by itself, and what that comes to. */
    const readOf = (result: TestedTag | undefined) => {
        const own = result?.types.find((each) => each.type === id)
        if (!result || !own) return undefined
        const takers = result.types.filter((each) => !each.refusal).map((each) => each.type)
        const others = takers.filter((each) => each !== id)
        const twice = result.refusal?.code === 'release.ambiguous_type'

        return { own, others, twice, refusal: result.refusal, ...tagVerdict(result, id, branchesOf) }
    }
    type Read = NonNullable<ReturnType<typeof readOf>>
    const results = new Map(test.data?.results.map((result) => [result.tag, result]))
    const rows = recent.map((tag) => ({ tag, read: readOf(results.get(tag)) }))
    const judged = rows.flatMap(({ tag, read }) => (read ? [{ tag, read }] : []))
    const typedRead = readOf(results.get(tried))
    const asked = typedRead ? [{ tag: tried, read: typedRead }, ...judged] : judged
    // By hand the type is named, so that another taking the tag refuses nothing.
    const overlapped = asked.filter(({ read }) =>
        manual ? !read.own.refusal && read.others.length : read.twice && !read.own.refusal
    )
    const sure = overlapped.filter(({ read }) => read.verdict === 'refused')
    const clashes = sure.length ? sure : overlapped
    const shared = [...new Set(clashes.flatMap(({ read }) => read.others))]
    const theirs = judged.find(
        ({ tag, read }) => !read.own.refusal && !read.others.length && !latest.get(tag)?.has(id)
    )
    const depending = judged.filter(({ read }) => read.verdict === 'depends').length
    const branches = branchesOf(id)
    const listOf = (words: readonly string[]) => joinAnd(words, t)
    /** Who has a tag from which branches, where several types take it and their branches tell them apart. */
    const splitWords = ({ from, elsewhere, refused }: BranchSplit) =>
        [
            ...from.map((each) =>
                t('releaseTypes.branchFrom', { name: named(each.type), branches: listOf(each.branches) })
            ),
            elsewhere && t('releaseTypes.branchElsewhere', { name: named(elsewhere) }),
            // Lists that overlap only in part: what two of them match is nobody's.
            from.length > 1 && t('releaseTypes.branchBoth', { count: from.length }),
            refused.length
                ? t('releaseTypes.branchRefused', { branches: listOf(refused) })
                : t('releaseTypes.branchNone')
        ]
            .filter(Boolean)
            .join(' ')
    /** Why this type by itself does not take a tag. */
    const ownWhy = ({ own }: Read) => {
        const words = own.refusal && REASONS[own.refusal.code as keyof typeof REASONS]

        return words ? t(words) : own.refusal && <Finding issue={own.refusal} />
    }
    /** Why a row is not taken: what the answer refuses it for, else what this type makes of it. */
    const why = (read: Read) => {
        if (read.verdict !== 'refused') {
            return read.own.refusal ? ownWhy(read) : read.split && splitWords(read.split)
        }
        if (!read.twice || read.own.refusal) return read.refusal && <Finding issue={read.refusal} />

        return t('releaseTypes.twice', { count: read.others.length, names: listOf(read.others.map(named)) })
    }
    const behind = saved === undefined || test.isPlaceholderData
    const failure = test.error
    const errors = member(failure instanceof ApiError ? failure.body : undefined, 'errors')
    // The first finding, whole: what names its sentence says it in the page's language.
    const broken =
        failure instanceof ApiError && failure.code === 'config.invalid' && Array.isArray(errors)
            ? {
                  message: String(member(errors[0], 'message') ?? failure.message),
                  words: member(errors[0], 'words') as ConfigIssue['words']
              }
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
                                          : typedRead.verdict === 'refused'
                                            ? t('releaseTypes.refused')
                                            : t('releaseTypes.branchDepends')}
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
                            {typedRead.verdict === 'refused' &&
                                (!typedRead.twice || typedRead.own.refusal) && (
                                    <p>{typedRead.refusal && <Finding issue={typedRead.refusal} />}</p>
                                )}
                            {typedRead.own.refusal && <p>{ownWhy(typedRead)}</p>}
                            {typedRead.split ? (
                                <p>
                                    {t('releaseTypes.branchDecides')} {splitWords(typedRead.split)}
                                </p>
                            ) : typedRead.verdict === 'refused' ? (
                                typedRead.twice && !typedRead.own.refusal && <p>{why(typedRead)}</p>
                            ) : (
                                // Who takes it: said only where announcing gives it to them.
                                typedRead.verdict === 'not' &&
                                typedRead.others.length > 0 && (
                                    <p>
                                        {t('releaseTypes.takenBy', {
                                            count: typedRead.others.length,
                                            names: listOf(typedRead.others.map(named))
                                        })}
                                    </p>
                                )
                            )}
                        </>
                    )}
                </div>
            )}
            {/* Not under a typed tag whose answer has already said so, with these branches. */}
            {branches.length > 0 && asked.length > 0 && !(typedRead?.split && !typedRead.own.refusal) && (
                <p className="soft">
                    {t('releaseTypes.branchNotTried', { name, branches: listOf(branches) })}
                </p>
            )}
            {shared.length > 0 && (
                <p className="fault fault--care" role="status">
                    <WarnIcon />
                    <span>
                        {t(
                            manual
                                ? 'releaseTypes.overlapManual'
                                : sure.length
                                  ? 'releaseTypes.overlap'
                                  : 'releaseTypes.overlapBranch',
                            { count: shared.length, names: listOf(shared.map(named)), tag: clashes[0]?.tag }
                        )}
                        {/* Who has it from where, unless it is said under the typed tag already. */}
                        {!manual &&
                            !sure.length &&
                            !(typedRead?.split && clashes[0]?.tag === tried) &&
                            clashes[0]?.read.split &&
                            ` ${splitWords(clashes[0].read.split)}`}
                    </span>
                </p>
            )}
            {theirs && (
                <p className="fault fault--care" role="status">
                    <WarnIcon />
                    <span>
                        {t('releaseTypes.takesTheirs', {
                            tag: theirs.tag,
                            name: listOf([...(latest.get(theirs.tag) ?? [])].map(named))
                        })}
                    </span>
                </p>
            )}
            {test.data?.warning && (
                <p className="soft">{kept(test.data.warningWords, 'message', test.data.warning)}</p>
            )}
            {broken !== undefined ? (
                <Note tone="error" title={t('releaseTypes.broken')}>
                    <p>
                        <Finding issue={broken} />
                    </p>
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
                        {depending > 0 && ` ${t('releaseTypes.dependOnBranch', { count: depending })}`}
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
                                // Refused and taken by another are both a no here; the next cell says which.
                                const open = read.verdict === 'takes' || read.verdict === 'depends'
                                const [tone, glyph] = STAMPS[open ? read.verdict : 'not']

                                return (
                                    <tr key={tag}>
                                        <th scope="row">
                                            <span className="ledger__free">{tag}</span>
                                        </th>
                                        <td data-label={t('releaseTypes.taken')}>
                                            <Stamp tone={tone} glyph={glyph}>
                                                {read.verdict === 'depends'
                                                    ? t('releaseTypes.branchDepends')
                                                    : t(open ? 'releaseTypes.yes' : 'releaseTypes.no')}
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
