// SPDX-License-Identifier: Apache-2.0
// One run (05 §7), at the address Grant gives to CI: what runs where and how far it has come. It is read
// again while the run is under way, and left alone once it is over.

import { ArrowIcon, OutIcon, ShieldIcon, StatusStamp, Trail } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link, Navigate, useParams } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { isRefused, type RunAnswer, type RunDetail } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { placesOf } from './release-ran.ts'
import { isWaiting, pagedEvery, pollEvery, tryAgain, useNow } from './release-runs.tsx'
import { ProjectNotes, Waiting } from './releases.tsx'
import { isOver } from './run-outcome.ts'
import { providerOf, type Station, stationsOf } from './run-story.ts'
import { durationText, isWebUrl, momentText, timeText } from './shown.ts'

/** As the address allows it: a word there is another route of the API, which answers with something else. */
const NUMBER = /^[1-9]\d{0,9}$/

export function Run() {
    const { project, number } = useParams({ from: '/projects/$project/runs/$number' })

    return (
        <OrgGate title={NUMBER.test(number) ? `Run #${number}` : 'Run'} wide ownHeading>
            {(_me, organization) => (
                <RunPage
                    key={`${project}/${number}`}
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
    const { id: org, client, stopped } = organization
    // Only for the colour of the place: the page stands without it.
    const config = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project),
        enabled: !stopped
    })
    const onReturn = ({ state }: { state: { error: Error | null; errorUpdatedAt: number } }) =>
        !isWaiting(state)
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
        return <Navigate to="/projects/$project/runs/$number" params={{ project: slug, number }} replace />
    }

    return (
        <>
            {!read.data && <h1 className="title">{NUMBER.test(number) ? `Run #${number}` : 'Run'}</h1>}
            <ProjectNotes project={project} organization={organization} saysAccess={false} />
            {!NUMBER.test(number) && (
                <p role="alert">
                    There is no such run.{' '}
                    <Link to="/projects/$project/runs" params={{ project }} className="underline">
                        See the runs of the project
                    </Link>
                </p>
            )}
            {read.isLoading && <Waiting label="Loading the run…" />}
            {read.isPending && read.isPaused && (
                <p className="text-sm" role="status">
                    This browser is offline. The run is read once it is back online.
                </p>
            )}
            <ErrorNote error={read.error}>
                {read.isRefetchError && <p>So this page may be out of date.</p>}
            </ErrorNote>
            {read.error && !isRefused(read.error) && (
                <p>
                    <button type="button" className="btn btn--s" onClick={() => void read.refetch()}>
                        Read again
                    </button>
                </p>
            )}
            {read.data && (
                <Shown
                    project={project}
                    answer={read.data}
                    color={
                        placesOf(config.data).find(({ id }) => id === read.data.run.environment?.id)?.color
                    }
                    now={now}
                />
            )}
        </>
    )
}

type ShownProps = { project: string; answer: RunAnswer; color: string | undefined; now: number }

function Shown({ project, answer: { run }, color, now }: ShownProps) {
    const link = run.external?.url && isWebUrl(run.external.url) ? run.external.url : undefined
    const provider = providerOf(run.executor)
    const environment = run.environment
    const clock = clockOf(run, now)

    return (
        <>
            <section className="runhead field" data-place={color}>
                <div className="runhead__in">
                    <div className="runhead__what">
                        <p className="runhead__state">
                            <span className="plate">
                                <StatusStamp run={run.status} />
                            </span>
                            <span>Run #{run.number}</span>
                        </p>
                        <h1 className="title">{run.action.label}</h1>
                        <p className="runhead__to">
                            {run.release.tag === null ? (
                                <span>Release not kept</span>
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
                                    <span className="sr">to </span>
                                    <span>{environment.name}</span>
                                    {environment.protected && (
                                        <>
                                            <ShieldIcon />
                                            <span className="sr">, protected</span>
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
                        {link && (
                            <a href={link} target="_blank" rel="noopener noreferrer" className="btn">
                                Open in {provider}
                                <OutIcon />
                            </a>
                        )}
                    </div>
                    <div className="runhead__line">
                        <Trail across label="How far this run is" steps={stepsOf(run, now)} />
                    </div>
                </div>
            </section>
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

function stepsOf(run: RunDetail, now: number) {
    // A moment says its day when it is not that of the one before it, the first when it is not today's.
    let before: string | number = now

    return stationsOf(run, now).map(({ key, name, state, at, said, more }: Station) => {
        const when = at && momentText(at, before, now)
        before = at ?? before

        return {
            key,
            name,
            state,
            detail: (at || said || more) && (
                <>
                    {(at || said) && (
                        <span>
                            {said && at ? `${said} ` : said}
                            {at && when && <Moment at={at} text={when} />}
                        </span>
                    )}
                    {more && <span>{more}</span>}
                </>
            )
        }
    })
}

/** The large figure of the head: how long, what is still needed, or that it never went. */
function clockOf(run: RunDetail, now: number): { big: string; small?: ReactNode } | undefined {
    const { startedAt, finishedAt, status, approval } = run
    // `at 10:51:07` today; another day is named in its place.
    const at = (value: string) => {
        const text = momentText(value, now, now)

        return (
            <>
                {text.includes(',') ? '' : 'at '}
                <Moment at={value} text={text} />
            </>
        )
    }

    if (startedAt) {
        if (run.resultMode === 'fire_and_forget') return { big: 'Sent', small: 'Grant does not follow it' }
        const from = Date.parse(startedAt)
        if (finishedAt)
            return {
                big: durationText(Date.parse(finishedAt) - from),
                small: <>finished {at(finishedAt)}</>
            }

        return isOver(status) ? undefined : { big: durationText(Math.max(1000, now - from)) }
    }
    if (status === 'awaiting_approval' && approval) {
        const needed = Math.max(0, approval.required - (approval.counting ?? run.approvals.recorded))
        const word = needed === 1 ? 'approval' : 'approvals'

        return { big: `${needed} of ${approval.required}`, small: `${word} still needed` }
    }
    if (!finishedAt) return undefined
    if (run.unstarted === 'never')
        return {
            big: run.executor === 'manual.checklist' ? 'Not started' : 'Not sent',
            small: at(finishedAt)
        }

    return { big: 'Not known', small: 'whether it started' }
}
