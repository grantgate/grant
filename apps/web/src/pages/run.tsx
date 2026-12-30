// SPDX-License-Identifier: Apache-2.0
// One run (05 §7), at the address Grant gives to CI: how far it has come, what it was given and where it
// runs. It is read again while the run is under way, and left alone once it is over.

import type { ExecutorKind } from '@grantgate/config-model'
import { ArrowIcon, Note, OutIcon, ShieldIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link, Navigate, useParams, useSearch } from '@tanstack/react-router'
import { type ReactNode, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { isRefused, type RunAnswer, type RunDetail, type RunEvent } from '../api.ts'
import { i18n } from '../i18n.ts'
import { useLiveState } from '../live-state.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { kept } from '../said.tsx'
import { runStatusWord, StatusStamp } from '../status.tsx'
import { Trail } from '../trail.tsx'
import { ErrorNote } from '../ui.tsx'
import { placesOf } from './release-ran.ts'
import { isWaiting, pagedEvery, pollEvery, tryAgain, useNow } from './release-runs.tsx'
import { ProjectNotes, Waiting } from './releases.tsx'
import { Cancel, Decide, useCanCancel, withdraws } from './run-actions.tsx'
import { Arrival } from './run-arrival.tsx'
import { type RunIntent, readRunIntent } from './run-intent.ts'
import { isOver } from './run-outcome.ts'
import { RunRecord } from './run-record.tsx'
import { providerOf, reportedAfter, type Station, sending, stationsOf, unanswered } from './run-story.ts'
import { Named } from './run-who.tsx'
import { Work } from './run-work.tsx'
import { durationText, isWebUrl, momentText, timeText } from './shown.ts'

/** As the address allows it: a word there is another route of the API, which answers with something else. */
const NUMBER = /^[1-9]\d{0,9}$/

/** A run that says nothing for this long is pointed out (05 §7). */
const QUIET_AFTER = 15 * 60_000

export function Run() {
    const { project, number } = useParams({ from: '/projects/$project/runs/$number' })
    const { t } = useTranslation('operate')

    return (
        <OrgGate
            title={NUMBER.test(number) ? t('runs.runNumber', { number }) : t('runs.run')}
            wide
            ownHeading
        >
            {(_me, organization) => (
                <RunPage
                    key={`${organization.id}/${project}/${number}`}
                    project={project}
                    number={number}
                    organization={organization}
                />
            )}
        </OrgGate>
    )
}

type PageProps = { project: string; number: string; organization: PinnedOrganization }

function RunPage({ project, number, organization }: PageProps) {
    const { t } = useTranslation('operate')
    const { id: org, client, stopped } = organization
    const search = useSearch({ strict: false }) as { intent?: unknown }
    // As the page was opened: it is taken out of the address once the person is brought there.
    const [intent] = useState(() => readRunIntent(search.intent))
    // Only for the colour of the place: the page stands without it.
    const config = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project),
        enabled: !stopped
    })
    const onReturn = ({ state }: { state: { error: Error | null; errorUpdatedAt: number } }) =>
        !isWaiting(state)
    // Drawn again when the stream goes or comes: the pace of asking below is worked out anew.
    useLiveState()
    const read = useQuery({
        queryKey: ['run', org, project, number],
        queryFn: () => client.run(project, number),
        enabled: !stopped && NUMBER.test(number),
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn,
        refetchInterval: ({ state }) =>
            pagedEvery({ error: state.error }, pollEvery(state.data ? [state.data.run] : []))
    })
    useAskAgainOnError(read.error)
    const now = useNow(read.data?.run.status === 'running' ? 1000 : undefined)
    const slug = read.data?.run.project.slug

    // The URL may hold the project's id: the page is at the project's slug, as its menu is.
    if (slug !== undefined && slug !== project) {
        const params = { project: slug, number }

        return <Navigate to="/projects/$project/runs/$number" params={params} search={true} replace />
    }

    return (
        <>
            {!read.data && (
                <h1 className="title">
                    {NUMBER.test(number) ? t('runs.runNumber', { number }) : t('runs.run')}
                </h1>
            )}
            <ProjectNotes project={project} organization={organization} saysAccess={false} />
            {!NUMBER.test(number) && (
                <p role="alert">
                    {t('runs.noSuchRun')}{' '}
                    <Link to="/projects/$project/runs" params={{ project }} className="underline">
                        {t('runs.seeRuns')}
                    </Link>
                </p>
            )}
            {read.isLoading && <Waiting label={t('runs.loadingRun')} />}
            {read.isPending && read.isPaused && (
                <p className="text-sm" role="status">
                    {t('runs.offlineRun')}
                </p>
            )}
            <ErrorNote error={read.error}>{read.isRefetchError && <p>{t('runs.staleRun')}</p>}</ErrorNote>
            {read.error && !isRefused(read.error) && (
                <p>
                    <button type="button" className="btn btn--s" onClick={() => void read.refetch()}>
                        {t('runs.readAgain')}
                    </button>
                </p>
            )}
            {read.data && (
                <Shown
                    project={project}
                    intent={intent}
                    answer={read.data}
                    readAt={read.dataUpdatedAt}
                    organization={organization}
                    following={!stopped && !read.error && read.fetchStatus !== 'paused'}
                    color={
                        placesOf(config.data).find(({ id }) => id === read.data.run.environment?.id)?.color
                    }
                    now={now}
                />
            )}
        </>
    )
}

type ShownProps = {
    project: string
    intent: RunIntent | undefined
    answer: RunAnswer
    readAt: number
    organization: PinnedOrganization
    /** Whether the page still reads the run. */
    following: boolean
    color: string | undefined
    now: number
}

function Shown(props: ShownProps) {
    const { project, intent, answer, readAt, organization, following, color, now } = props
    const { t } = useTranslation('operate')
    const { run, events } = answer
    const link = run.external?.url && isWebUrl(run.external.url) ? run.external.url : undefined
    const provider = providerOf(run.executor)
    const environment = run.environment
    const reported = reportedAfter(run, events)
    const clock = clockOf(run, now, !!reported)
    const { can: canCancel, roles } = useCanCancel(run, project, organization)
    // Opened by the address, or by a press: the form takes the focus for a press only.
    const [cancelling, setCancelling] = useState<false | 'asked' | 'arrived'>(
        intent === 'cancel' ? 'arrived' : false
    )
    const cancelButton = useRef<HTMLButtonElement>(null)
    const keep = () => {
        setCancelling(false)
        cancelButton.current?.focus()
    }
    const sent = unanswered(events, readAt)
    // The page is read again while the run is under way: a new status is said once, and none on arrival
    // (WCAG 4.1.3).
    const [seen, setSeen] = useState(run.status)
    const [said, setSaid] = useState('')
    if (seen !== run.status) {
        setSeen(run.status)
        setSaid(t('runs.statusNow', { number: run.number, status: runStatusWord(run.status) }))
    }

    return (
        <>
            <p className="sr" role="status">
                {said}
            </p>
            <section className="runhead field" data-place={color}>
                <div className="runhead__in">
                    <div className="runhead__what">
                        <p className="runhead__state">
                            <span className="plate">
                                <StatusStamp run={run.status} />
                            </span>
                            <span>{t('runs.runNumber', { number: run.number })}</span>
                        </p>
                        <h1 className="title">
                            {run.action.label}
                            {/* The tab's title is this: runs of one action and its own page differ by it. */}
                            <span className="sr"> · {t('runs.runNumber', { number: run.number })}</span>
                        </h1>
                        <p className="runhead__to">
                            {run.release.tag === null ? (
                                <span>{t('runs.releaseNotKept')}</span>
                            ) : (
                                <Link
                                    to="/projects/$project/releases/$releaseId"
                                    params={{ project, releaseId: run.release.id }}
                                    className="underline"
                                >
                                    {run.release.tag}
                                </Link>
                            )}
                            {environment && (
                                <>
                                    <ArrowIcon />
                                    <span className="sr">{t('runs.to')}</span>
                                    <span>{environment.name}</span>
                                    {environment.protected && (
                                        <>
                                            <ShieldIcon />
                                            <span className="sr">{t('runs.protected')}</span>
                                        </>
                                    )}
                                </>
                            )}
                        </p>
                    </div>
                    <div className="runhead__side">
                        {clock && (
                            <p className="runhead__clock">
                                {clock.big}
                                {clock.small && <small>{clock.small}</small>}
                            </p>
                        )}
                        <div className="runhead__do">
                            {link && (
                                <a href={link} target="_blank" rel="noopener noreferrer" className="btn">
                                    {provider === 'GitHub' ? t('runs.openGithub') : t('runs.openProvider')}
                                    <OutIcon />
                                </a>
                            )}
                            {canCancel && (
                                <button
                                    ref={cancelButton}
                                    type="button"
                                    className="btn"
                                    aria-expanded={!!cancelling}
                                    onClick={() => setCancelling(cancelling ? false : 'asked')}
                                >
                                    {withdraws(run, organization.viewer)
                                        ? t('runs.withdrawRequest')
                                        : t('runs.cancelRun')}
                                </button>
                            )}
                            {/* The release's own form asks and decides: nothing is sent from here. */}
                            {isOver(run.status) && run.release.tag !== null && (
                                <Link
                                    to="/projects/$project/releases/$releaseId"
                                    params={{ project, releaseId: run.release.id }}
                                    search={{ action: run.action.id, environment: environment?.id }}
                                    className="btn"
                                >
                                    {t('runs.runAgain')}
                                </Link>
                            )}
                        </div>
                    </div>
                    <div className="runhead__line">
                        <Trail
                            across
                            label={t('runs.howFar')}
                            steps={stepsOf(stationsOf(run, sent, !!reported, now), now)}
                        />
                    </div>
                </div>
            </section>
            {intent && (
                <Arrival intent={intent} project={project} run={run} canCancel={canCancel} roles={roles} />
            )}
            <Cancel
                run={run}
                organization={organization}
                asked={!!cancelling}
                open={!!cancelling && canCancel}
                arrived={cancelling === 'arrived'}
                onClose={keep}
                roles={roles}
                inFlight={sending(events, readAt)}
            />
            <Decide run={run} organization={organization} openReject={intent === 'reject'} />
            <Work run={run} organization={organization} readAt={readAt} />
            <RunNotes run={run} events={events} readAt={readAt} link={link} sent={sent} reported={reported} />
            <div className="cols">
                <RunRecord
                    answer={answer}
                    readAt={readAt}
                    organization={organization}
                    following={following}
                    now={now}
                />
                <div className="cols__rail">
                    <Given run={run} />
                    <Runs run={run} link={link} reported={!!reported} />
                </div>
            </div>
        </>
    )
}

function Moment({ at, text }: { at: string; text: string }) {
    return (
        <time dateTime={at} title={timeText(at)}>
            {text}
        </time>
    )
}

/** A day's name after other words: `since yesterday, 10:51`. */
const within = (when: string) => when.replace(/^(Today|Yesterday)/, (day) => day.toLowerCase())

function stepsOf(stations: Station[], now: number) {
    // A moment says its day when it is not that of the one before it, the first when it is not today's.
    let before: string | number = now

    return stations.map(({ key, name, state, at, said, who, more }) => {
        const when = at && momentText(at, before, now)
        before = at ?? before

        return {
            key,
            name,
            state,
            detail: (at || said || who || more) && (
                <>
                    {(at || said) && (
                        <span>
                            {said && at ? `${said} ` : said}
                            {at && when && <Moment at={at} text={said ? within(when) : when} />}
                        </span>
                    )}
                    {(who || more) && (
                        <span>
                            {who && <Named who={who} />}
                            {who && more && ', '}
                            {more}
                        </span>
                    )}
                </>
            )
        }
    })
}

/** The large figure of the head: how long, what is still needed, or that it never went. */
function clockOf(
    run: RunDetail,
    now: number,
    reported: boolean
): { big: string; small?: ReactNode } | undefined {
    const t = i18n.getFixedT(null, 'operate')
    const { startedAt, finishedAt, status, approval } = run
    // `at 10:51:07` today; another day is named in its place.
    const at = (value: string) => {
        const text = momentText(value, now, now)

        return text.includes(',') ? (
            <Moment at={value} text={within(text)} />
        ) : (
            <Trans
                ns="operate"
                i18nKey="runs.at"
                values={{ time: <Moment at={value} text={within(text)} /> }}
            />
        )
    }

    if (startedAt) {
        if (run.resultMode === 'fire_and_forget') return { big: t('runs.sent'), small: t('runs.notFollowed') }
        const from = Date.parse(startedAt)
        if (finishedAt)
            return {
                big: durationText(Date.parse(finishedAt) - from),
                small: <Trans ns="operate" i18nKey="runs.finishedAt" values={{ when: at(finishedAt) }} />
            }

        return isOver(status) ? undefined : { big: durationText(Math.max(1000, now - from)) }
    }
    if (status === 'awaiting_approval' && approval) {
        const needed = Math.max(0, approval.required - (approval.counting ?? run.approvals.recorded))
        return {
            big: t('runs.approvedOf', { count: needed, required: approval.required }),
            small: t('runs.approvalsStill', { count: needed })
        }
    }
    if (!finishedAt || reported) return undefined
    if (run.unstarted === 'never')
        return {
            big: run.executor === 'manual.checklist' ? t('runs.notStarted') : t('runs.notSent'),
            small: at(finishedAt)
        }

    return { big: t('runs.notKnownShort'), small: t('runs.whetherStarted') }
}

const mayStillRun = ({ status, unstarted, result }: RunDetail, reported: boolean) =>
    status === 'cancelled' &&
    !reported &&
    (unstarted === 'not_known' || result?.error?.code === 'cancelled_unconfirmed')

/** Whether a notice prints the run's note: where none does, the facts do. */
const noteNoticed = (run: RunDetail, reported: boolean) =>
    !run.result?.error?.message &&
    (['dispatch_failed', 'failed', 'timed_out'].includes(run.status) || mayStillRun(run, reported))

type NotesProps = {
    run: RunDetail
    events: RunEvent[]
    readAt: number
    link: string | undefined
    sent: ReturnType<typeof unanswered>
    reported: ReturnType<typeof reportedAfter>
}

/** What a person should know before doing anything about this run. */
function RunNotes({ run, events, readAt, link, sent, reported }: NotesProps) {
    const { t } = useTranslation('operate')
    const { status, action, result, environment } = run
    const provider = providerOf(run.executor)
    const Provider = provider === 'GitHub' ? provider : t('runs.providerTitle')
    const byHand = run.resultMode === 'manual'

    const error = result?.error
    const said = error?.message ?? result?.note
    const words = (
        <>
            {said && (
                <p className="said">{error?.message ? kept(error.words, 'message', error.message) : said}</p>
            )}
            {error?.hint && <p>{kept(error.words, 'hint', error.hint)}</p>}
        </>
    )
    // Where the server says what to do, the page does not say it a second time.
    const advice = (text: string) => !error?.hint && <p>{text}</p>
    const plain = !error?.message && !error?.hint
    // What Grant wrote of its own trouble is not a word from the run.
    const heard = events.findLast(({ type }) => type !== 'error' && type !== 'card_updated')
    const lastWord = heard?.createdAt ?? run.startedAt
    // Up to the last read: a page that cannot read has not heard that the run is silent.
    const silent = lastWord ? readAt - Date.parse(lastWord) : 0
    const waiting = run.dispatchUncertain && !isOver(status) ? sent : undefined

    return (
        <>
            {status === 'dispatch_failed' &&
                (run.unstarted === 'never' ? (
                    <Note tone="error" title={t('runs.didNotStart', { action: action.label })}>
                        {words}
                        <p>
                            {environment
                                ? t('runs.nothingRanAt', { place: environment.name })
                                : t('runs.nothingRan')}
                        </p>
                    </Note>
                ) : (
                    <Note tone="error" title={t('runs.cannotSayStarted', { action: action.label })}>
                        {words}
                        {advice(t('runs.mayBeRunningCheck', { provider }))}
                    </Note>
                ))}
            {status === 'failed' && (
                <Note
                    tone="error"
                    title={
                        environment
                            ? t('runs.failedAt', { action: action.label, place: environment.name })
                            : t('runs.failed', { action: action.label })
                    }
                    actions={
                        plain &&
                        link && (
                            <Out href={link}>
                                {provider === 'GitHub' ? t('runs.openGithub') : t('runs.openProvider')}
                            </Out>
                        )
                    }
                >
                    {words}
                    {plain && <p>{byHand ? t('runs.failedByHand') : t('runs.seeWrong', { provider })}</p>}
                </Note>
            )}
            {reported && (
                <Note tone="care" title={t('runs.reportedAfter', { said: reported.said })}>
                    {reported.note && <p className="said">{reported.note}</p>}
                    <p>{t('runs.staysCancelled')}</p>
                </Note>
            )}
            {mayStillRun(run, !!reported) && (
                <Note tone="care" title={t('runs.mayStillRunning')}>
                    {words}
                    {advice(t('runs.cancelledSide', { provider }))}
                </Note>
            )}
            {status === 'timed_out' && (
                <Note tone="care" title={t('runs.stoppedWaiting')}>
                    {words}
                    {advice(byHand ? t('runs.checkDone') : t('runs.checkThere', { provider }))}
                </Note>
            )}
            {status === 'running' && !byHand && silent >= QUIET_AFTER && (
                <Note tone="care" title={t('runs.noUpdatesFor', { duration: durationText(silent) })}>
                    <p>{t('runs.mayStillGoing', { provider })}</p>
                </Note>
            )}
            {waiting === 'silent' && (
                <Note tone="care" title={t('runs.sentNoAnswer')}>
                    <p>{t('runs.providerMayBeRunning', { provider: Provider })}</p>
                </Note>
            )}
            {waiting === 'unclear' && (
                <Note tone="care" title={t('runs.cannotTellStarted')}>
                    <p>{t('runs.providerMayBeRunning', { provider: Provider })}</p>
                </Note>
            )}
            {waiting === 'accepted' && (
                <Note tone="care" title={t('runs.sentLooking')}>
                    <p>{t('runs.acceptedWithoutRun', { provider: Provider })}</p>
                </Note>
            )}
            {run.releaseChanged && status === 'awaiting_approval' && (
                <Note tone="care" title={t('runs.builtAgain')}>
                    <p>{t('runs.cannotApprove')}</p>
                </Note>
            )}
        </>
    )
}

type Value = NonNullable<RunDetail['inputs']>[number]['value']

const valueText = (value: Value): string => {
    const t = i18n.getFixedT(null, 'operate')

    if (Array.isArray(value)) return value.map(valueText).join(', ') || t('runs.none')
    if (typeof value === 'boolean') return value ? t('runs.yes') : t('runs.no')

    return value === null || value === '' ? t('runs.none') : String(value)
}

/** The inputs as they were given. The server leaves a secret one out. */
function Given({ run }: { run: RunDetail }) {
    const { t } = useTranslation('operate')

    return (
        <section aria-labelledby="given">
            <h2 className="h" id="given">
                {t('runs.given')}
            </h2>
            {run.inputs === null && <p className="text-ink-soft">{t('runs.cannotShowInputs')}</p>}
            <dl className="facts">
                {run.inputs?.map(({ key, label, value }) => (
                    <div key={key}>
                        <dt>{label}</dt>
                        <dd>{valueText(value)}</dd>
                    </div>
                ))}
                <div>
                    <dt>{t('runs.reason')}</dt>
                    <dd>{run.reason ?? <span className="text-ink-soft">{t('runs.noneGiven')}</span>}</dd>
                </div>
            </dl>
        </section>
    )
}

const EXECUTORS = {
    'github.workflow_dispatch': 'runs.githubWorkflow',
    'http.request': 'runs.httpRequest',
    'manual.checklist': 'runs.checklistExecutor'
} as const satisfies Partial<Record<ExecutorKind, string>>

function Out({ href, children }: { href: string; children: ReactNode }) {
    return (
        <a href={href} target="_blank" rel="noopener noreferrer" className="facts__link">
            {children}
            <OutIcon />
        </a>
    )
}

function Runs({ run, link, reported }: { run: RunDetail; link: string | undefined; reported: boolean }) {
    const { t } = useTranslation('operate')
    const { executor, external, result, release } = run
    const executorKey = executor ? EXECUTORS[executor as keyof typeof EXECUTORS] : undefined
    // The provider's own word only: `conclusion` is Grant's, and says what the stamp says.
    const providerStatus = result?.providerStatus
    // Once for each address.
    const links = new Map(
        (result?.links ?? []).flatMap(({ label, url }) =>
            url && url !== link && isWebUrl(url) ? [[url, label || url] as const] : []
        )
    )
    // A connector with no id of the provider's own keeps the run's, which names nothing there.
    const theirs = external?.id === run.id ? undefined : external?.id
    const name = theirs ? t('runs.runId', { id: theirs }) : t('runs.runThere')

    return (
        <section aria-labelledby="runs">
            <h2 className="h" id="runs">
                {t('runs.whereRuns')}
            </h2>
            <dl className="facts">
                <div>
                    <dt>{t('runs.executor')}</dt>
                    <dd>{executor ? (executorKey ? t(executorKey) : executor) : t('runs.notKnownShort')}</dd>
                </div>
                {(release.commitSha || run.releaseChanged) && (
                    <div>
                        <dt>{t('runs.commit')}</dt>
                        <dd>
                            {/* The release is read as it is now: a later build's commit is not this run's. */}
                            {run.releaseChanged ? (
                                t('runs.builtAgainSince')
                            ) : (
                                <code title={release.commitSha ?? ''}>{release.commitSha?.slice(0, 7)}</code>
                            )}
                        </dd>
                    </div>
                )}
                {providerStatus && (
                    <div>
                        <dt>{t('runs.providerSaid')}</dt>
                        <dd>{providerStatus}</dd>
                    </div>
                )}
                {result?.note && !noteNoticed(run, reported) && (
                    <div>
                        <dt>{t('runs.note')}</dt>
                        <dd>{result.note}</dd>
                    </div>
                )}
                {(link || theirs || links.size > 0) && (
                    <div>
                        <dt>{t('runs.links')}</dt>
                        <dd>
                            {link ? <Out href={link}>{name}</Out> : theirs && <span>{name}</span>}
                            {[...links].map(([url, label]) => (
                                <Out key={url} href={url}>
                                    {label}
                                </Out>
                            ))}
                        </dd>
                    </div>
                )}
            </dl>
        </section>
    )
}
