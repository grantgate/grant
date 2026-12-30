// SPDX-License-Identifier: Apache-2.0
// Running actions on a release (05 §6): what can be pressed in each environment and why not, and the form for
// what was pressed. The list advises; `POST /runs` decides, and nothing is sent until Run is pressed there.

import { type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import { Button, InfoIcon, Note, Places, Stations, WarnIcon } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    type ActionOffer,
    type ActionPlace,
    ApiError,
    apiFor,
    type Blocked,
    isRefused,
    type Me,
    type PublishedConfig,
    type ReleaseActions
} from '../api.ts'
import { type PinnedOrganization, useAskAgainOnError, useAskAgainWhenRefused } from '../org-gate.tsx'
import { Titled } from '../said.tsx'
import { shownSentences, titleAndDetail } from '../server-words.ts'
import { StatusStamp } from '../status.tsx'
import { Trail } from '../trail.tsx'
import { ErrorNote } from '../ui.tsx'
import { nextSteps } from './release-next.tsx'
import { isDanger, Notes, Place, Why } from './release-place.tsx'
import { isWaiting, READ_EVERY, READ_WAITING, tryAgain, waitAsAsked } from './release-runs.tsx'
import { gateOf, isPlaced, latestRuns, layoutOf, nextPlace, otherBuild } from './release-shape.ts'
import { AskedFor, RunForm } from './run-form.tsx'
import { ageText } from './shown.ts'

/**
 * A new Idempotency-Key, as `POST /runs` wants one: a UUID. `crypto.randomUUID` needs a secure context, which
 * a dashboard served over plain HTTP is not.
 */
function newKey() {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const hex = Array.from(bytes, (byte, at) => {
        const value = at === 6 ? (byte & 0x0f) | 0x40 : at === 8 ? (byte & 0x3f) | 0x80 : byte

        return value.toString(16).padStart(2, '0')
    }).join('')

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The longest wait for a freeze's end: a timer cannot hold a far longer one. */
const LONGEST_WAIT = 3_600_000

const FINISHED: readonly RunStatus[] = TERMINAL_RUN_STATUSES

/** When to read again for what blocks a button, where that passes by itself. */
function untilPassed(blocked: Blocked | null): number | false {
    if (blocked?.code === 'run.lock_conflict') return READ_WAITING
    // A rerun is barred for good by a run that has finished, and until it does by one that has not.
    if (blocked?.code === 'run.rerun_not_allowed') {
        return FINISHED.includes(blocked.blockedBy.status) ? false : READ_WAITING
    }
    if (blocked?.code !== 'run.freeze_active') return false

    const left = blocked.freezeEndsAt === null ? 0 : Date.parse(blocked.freezeEndsAt) - Date.now()

    // With no end, or one that should have passed, the freeze may be lifted at any time.
    return left > 0 ? Math.min(Math.max(left + 1000, READ_EVERY), LONGEST_WAIT) : READ_WAITING
}

/** How long until the actions are to be read again by themselves. */
function readAgainIn(data: ReleaseActions | undefined) {
    const waits = (data?.places ?? [])
        .flatMap<number | false>((place) => [
            place.blocked ? READ_WAITING : false,
            ...place.actions.map((offer) => untilPassed(offer.blocked))
        ])
        .filter((wait) => wait !== false)

    return waits.length > 0 && Math.min(...waits)
}

interface Shown {
    release: { id: string; tag: string; version: string; revision: number }
    /** The release's id as the page's address writes it, under which the page keeps what it read. */
    pageId: string
    project: { id: string; slug: string; name: string }
    user: Me['user']
    organization: PinnedOrganization
    /** The page's clock, by which every age on it is written. */
    now: number
    /** The published configuration, which tells what an action runs. */
    published?: PublishedConfig | null
}

/** What a release page was asked to open: the form of one action, in one environment. */
export interface ReleasePress {
    action?: string
    environment?: string
}

export function readReleasePress(search: Record<string, unknown>): ReleasePress {
    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

    return {
        ...(text(search.action) && { action: text(search.action) }),
        ...(text(search.environment) && { environment: text(search.environment) })
    }
}

/** What was pressed, as it was offered then. */
interface Open {
    environment: ActionPlace['environment']
    offer: ActionOffer
    /** One for each form opened, so that every try made from it starts one run. */
    key: string
    releaseRevision: number
    configRevisionId: string
    /** This form has started its run. */
    started?: true
}

/** As wide as a phone, where the place beside an upright line stands above it. */
const PHONE = '(max-width: 47.99rem)'

/**
 * The runs the actions name as this release’s, or as standing in the way, each with how it stands. The runs stop
 * being read once none is unfinished while the actions go on, so one started elsewhere is first heard of here.
 */
function namedRuns(data: ReleaseActions | undefined, releaseId: string) {
    return (data?.places ?? []).flatMap(({ lastSucceeded, actions }) => [
        ...(lastSucceeded?.release.id === releaseId ? [`${lastSucceeded.run.id} succeeded`] : []),
        ...actions.flatMap(({ blocked }) => {
            const run =
                blocked?.code === 'run.lock_conflict'
                    ? blocked.holder
                    : blocked?.code === 'run.rerun_not_allowed'
                      ? blocked.blockedBy
                      : undefined

            return run ? [`${run.id} ${run.status}`] : []
        })
    ])
}

/** An action in its place, as the panel tells one from another. */
const actionAt = (environment: ActionPlace['environment'], actionId: string) =>
    `${environment?.id ?? ''}/${actionId}`

const sameEnvironment = (a: ActionPlace['environment'], b: ActionPlace['environment']) =>
    (a?.id ?? null) === (b?.id ?? null)

export function ActionPanel({ release, pageId, project, user, organization, now, published }: Shown) {
    const { t } = useTranslation('operate')
    const { id: org, stopped } = organization
    // What may be pressed depends on who is looking.
    const actionsKey = ['release-actions', org, organization.viewer, release.id]
    const {
        data,
        error,
        isFetching,
        dataUpdatedAt,
        isStale,
        isFetchedAfterMount: actionsFetched
    } = useQuery({
        queryKey: actionsKey,
        queryFn: () => apiFor(org, organization.viewer).releaseActions(release.id),
        enabled: !stopped,
        staleTime: READ_EVERY,
        retry: tryAgain,
        refetchOnWindowFocus: (query) => !isWaiting(query.state),
        refetchOnReconnect: (query) => !isWaiting(query.state),
        // Skipped while the tab is hidden. While these are of an older build than the page, they are read
        // until they are not, and a read that failed is tried again.
        refetchInterval: (query) => {
            if (isRefused(query.state.error)) return false
            const older =
                query.state.data !== undefined && query.state.data.releaseRevision < release.revision

            return (
                waitAsAsked(query.state.error) ||
                (older && READ_EVERY) ||
                (query.state.error !== null && READ_WAITING) ||
                readAgainIn(query.state.data)
            )
        }
    })
    useAskAgainOnError(error)
    // The page reads the release. This watches that read, to say why it fails, and to ask again while the
    // release is the older of the two.
    const releaseKey = ['release', org, pageId]
    const releaseLags = data !== undefined && data.releaseRevision > release.revision
    const { error: releaseError } = useQuery({
        queryKey: releaseKey,
        queryFn: () => organization.client.release(pageId),
        enabled: !stopped,
        staleTime: Number.POSITIVE_INFINITY,
        retry: tryAgain,
        refetchInterval: (query) =>
            releaseLags && !isRefused(query.state.error) && (waitAsAsked(query.state.error) || READ_EVERY)
    })
    useAskAgainOnError(releaseError)
    // Presses whose answers were lost, by the key each went under: until an answer under that key says what
    // became of it, or a run of its action is created. Kept while the page is.
    const [lost, setLost] = useState<Array<{ key: string; action: string }>>([])
    const isLost = (key: string) => lost.some((mark) => mark.key === key)
    // Such a run may be committed after the page has read, so the runs are read on while one is open. The
    // observer is on before that: one switched on then would read at once, inside a wait too.
    const looking = lost.length > 0
    const runsKey = ['release-runs', org, release.id]
    const {
        data: runs,
        error: runsError,
        isFetching: runsFetching,
        isFetchedAfterMount: runsFetched
    } = useQuery({
        queryKey: runsKey,
        queryFn: () => organization.client.releaseRuns(project.id, release.id),
        enabled: !stopped,
        staleTime: Number.POSITIVE_INFINITY,
        retry: tryAgain,
        // What was kept from an earlier visit is read again: what comes first is settled by it.
        refetchOnMount: (query) => !isWaiting(query.state) && 'always',
        refetchOnWindowFocus: (query) => looking && !isWaiting(query.state),
        refetchOnReconnect: (query) => looking && !isWaiting(query.state),
        refetchInterval: (query) =>
            looking && !isRefused(query.state.error) && (waitAsAsked(query.state.error) || READ_WAITING)
    })
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const readActions = () => void queryClient.invalidateQueries({ queryKey: actionsKey })
    const readRelease = () => void queryClient.invalidateQueries({ queryKey: releaseKey })
    const readRuns = () => void queryClient.invalidateQueries({ queryKey: runsKey })
    // At once, for a press left unsure: but not inside a wait the server asked for, after which the interval
    // reads, nor once the read was refused.
    const lookForRun = () => {
        const state = queryClient.getQueryState(runsKey)
        if (state && (isWaiting(state) || isRefused(state.error))) return
        readRuns()
    }
    const onChanged = () => {
        readActions()
        readRuns()
    }
    const [open, setOpen] = useState<Open | null>(null)
    // A form that is sending, or waits for a passkey, must not be taken away: the other buttons wait.
    const [busy, setBusy] = useState(false)
    // The action whose form was closed, for the focus to go back to.
    const [returned, setReturned] = useState<{ environmentId: string | null; actionId: string } | null>(null)
    const panel = useRef<HTMLElement>(null)
    // Which place is open beside an upright line: the one chosen, else the next one as it first was.
    const [chosen, setChosen] = useState<string>()
    // A station that was just chosen, anew each time: on a phone its place is above, maybe out of view.
    const [brought, setBrought] = useState<{ id: string }>()
    useEffect(() => {
        if (!brought || !window.matchMedia(PHONE).matches) return
        const place = panel.current?.querySelector<HTMLElement>('.upright > .place:not([hidden])')
        place?.scrollIntoView({ block: 'start' })
        place?.querySelector<HTMLElement>('.place__name')?.focus({ preventScroll: true })
    }, [brought])
    const [anchor, setAnchor] = useState<string>()

    // Published since the configuration was read: it is read again, once for each revision the actions name,
    // so that what happens next is said by the one they were offered by.
    const outdated =
        published && data && published.revisionId !== data.configRevisionId ? data.configRevisionId : null
    useEffect(() => {
        if (outdated === null) return
        void queryClient.invalidateQueries({ queryKey: ['config', org, project.slug] })
    }, [outdated, queryClient, org, project.slug])

    // What is pressed must be what the page shows: until the two reads are of one build, nothing is sent.
    const behind = data !== undefined && data.releaseRevision !== release.revision
    // Which of them is of the older build, and the build it is behind: each such pair is read at once, and
    // then every while until they agree.
    const lagging = !behind
        ? null
        : releaseLags
          ? `release ${data.releaseRevision}`
          : `actions ${release.revision}`
    useEffect(() => {
        if (lagging === null) return
        const queryKey = lagging.startsWith('release')
            ? ['release', org, pageId]
            : ['release-actions', org, organization.viewer, release.id]
        void queryClient.invalidateQueries({ queryKey })
    }, [lagging, queryClient, org, organization.viewer, release.id, pageId])
    // Each such run is asked after once: one of another release never comes into the list.
    const askedAfter = useRef(new Set<string>())
    const known = new Set(runs?.items.map((run) => `${run.id} ${run.status}`))
    const unheard =
        runs === undefined
            ? ''
            : namedRuns(data, release.id)
                  .filter((run) => !known.has(run))
                  .join()
    useEffect(() => {
        const fresh = unheard.split(',').filter((run) => run !== '' && !askedAfter.current.has(run))
        const queryKey = ['release-runs', org, release.id]
        const state = queryClient.getQueryState(queryKey)
        if (fresh.length === 0 || (state && (isWaiting(state) || isRefused(state.error)))) return
        for (const run of fresh) askedAfter.current.add(run)
        void queryClient.invalidateQueries({ queryKey })
    }, [unheard, queryClient, org, release.id])
    const places = [...(data?.places ?? [])]

    // What was last read of the place a form is open in, and where in the line it stood.
    const [seen, setSeen] = useState<{ place: ActionPlace; at: number }>()
    const listedAt = open
        ? places.findIndex((place) => sameEnvironment(place.environment, open.environment))
        : -1
    if (listedAt >= 0 && seen?.place !== places[listedAt]) {
        setSeen({ place: places[listedAt] as ActionPlace, at: listedAt })
    }
    // The form stays where it was opened, also when that environment is no longer listed: with what was last
    // read of it, and nothing to press.
    if (open && listedAt < 0 && seen) places.splice(seen.at, 0, { ...seen.place, blocked: null, actions: [] })

    // An environment always has its place; what has none is shown only where there is something in it.
    const listed = places.filter(
        (place) =>
            place.environment ||
            place.blocked ||
            place.actions.length > 0 ||
            (open && sameEnvironment(place.environment, open.environment))
    )
    const nothing = !places.some((place) => place.blocked || place.actions.length > 0) && !open
    const placed = listed.filter(isPlaced)
    const loose = listed.find((place) => !place.environment)
    const layout = layoutOf(placed)
    const formAt = layout.shape === 'upright' ? open?.environment?.id : undefined
    // Nothing stands before the first step of the line, so its places have no gate.
    const firstStep = placed[0]?.environment.order
    // The newest build either read knows of: a run of another says nothing of what this one did.
    const build = Math.max(release.revision, data?.releaseRevision ?? 0)
    const latest = latestRuns(runs?.items ?? [], build)
    // That nothing ran in a place is known only where every run of the release has been read.
    const complete = runs !== undefined && !runs.nextCursor
    const next = nextPlace(placed, latest, build)
    // Read since the page was opened, or refused: what was kept from an earlier visit may be out of date.
    const runsRead = runsFetched || (runsError !== null && !runsFetching)
    const actionsRead = data !== undefined && (actionsFetched || (!isStale && !isFetching))
    // "Next" is said of a place only where something can be pressed, and once it is known what ran there.
    const upNext =
        runsRead &&
        runs !== undefined &&
        next !== undefined &&
        (complete || latest.has(next)) &&
        placed.some((place) => place.environment.id === next && place.actions.some((each) => !each.blocked))
            ? next
            : undefined
    // A run that ends afterwards must not move what is open, or what comes first on a phone.
    useEffect(() => {
        if (anchor === undefined && runsRead && actionsRead) setAnchor(next)
    }, [anchor, runsRead, actionsRead, next])
    const here = (id: string | undefined) => placed.some((place) => place.environment.id === id)
    const first = here(anchor) ? anchor : next
    const selected = here(chosen) ? chosen : first
    // Nor does it move once the person has chosen a place or opened a form.
    const hold = () => setAnchor((held) => held ?? first)
    // Asked for by the link that brought the person here, as "Run again" does: taken up once, when the page
    // shows what a press would act on. It opens the form as a press would, and sends nothing.
    const asked = useSearch({ strict: false }) as ReleasePress
    const navigate = useNavigate()
    const takenUp = useRef(false)
    const [missing, setMissing] = useState<ReleasePress & { key: 'missingGone' | 'missingIncomplete' }>()
    const found = data?.places.some(
        ({ environment, actions }) =>
            environment?.id === missing?.environment && actions.some(({ id }) => id === missing?.action)
    )
    if (missing && found) setMissing(undefined)
    useEffect(() => {
        if (takenUp.current || !asked.action || !data || !actionsRead || !runsRead) return
        if (behind || organization.stopped) return
        takenUp.current = true
        // Out of the address, so that going back or a reload does not open the form again.
        const taken = { action: undefined, environment: undefined }
        void navigate({
            to: '.',
            search: (before) => ({ ...before, ...taken }),
            replace: true,
            resetScroll: false
        })
        const place = data.places.find(({ environment }) => environment?.id === asked.environment)
        const offer = place?.actions.find(({ id }) => id === asked.action)
        panel.current?.focus()
        if (place?.blocked || offer?.blocked) {
            // Brought into view, with the reason under it, of the whole place or of the button.
            setChosen(asked.environment)
        } else if (place && offer) {
            press(place, offer)
        } else {
            const key = data.incomplete === null ? 'missingGone' : 'missingIncomplete'
            setMissing({ ...asked, key })
        }
    })
    // The column a form is open in takes the room. A place beside an upright line has it already.
    const openAt = placed.findIndex(
        (place) => open !== null && sameEnvironment(place.environment, open.environment)
    )
    const openColumn =
        openAt < 0 || layout.shape === 'upright' || layout.shape === 'one'
            ? undefined
            : (layout.at.get(placed[openAt]?.environment.id ?? '')?.column ?? openAt + 1)
    // Said once for all buttons: it is the same for each.
    const forbidden = places
        .flatMap((place) => place.actions)
        .find((offer) => offer.blocked?.code === 'auth.forbidden')?.blocked
    const short = data?.incomplete ? shownSentences(data.incompleteWords, data.incomplete) : undefined

    const form = ({ environment, offer: pressed, key, started, ...then }: Open, place: ActionPlace) => {
        const offer = place.actions.find((each) => each.id === pressed.id)
        // As it is offered now; what was pressed once it is gone, and for the run that has started.
        const now = (!started && offer) || pressed
        const current = data as NonNullable<typeof data>
        // Not listed where the list does not have everything: it may only have been left out.
        const untold = !offer && !place.blocked && current.incomplete !== null
        const gone = place.blocked && titleAndDetail(place.blocked)
        const changed =
            !started &&
            (current.releaseRevision !== then.releaseRevision ||
                current.configRevisionId !== then.configRevisionId)

        return (
            <OpenForm key={key}>
                <RunForm
                    lead={
                        <>
                            <AskedFor
                                headed
                                action={now.label}
                                environment={environment}
                                release={release}
                                project={project}
                                requester={user}
                            />
                            <Notes offer={now} />
                            {changed && (
                                <p role="alert" className="note note--care">
                                    <WarnIcon />
                                    <span>{t('releases.changed')}</span>
                                </p>
                            )}
                        </>
                    }
                    next={
                        <>
                            <h4 className="font-medium">{t('releases.whatNext')}</h4>
                            <Trail
                                label={t('releases.whatNext')}
                                steps={nextSteps(now, published, current.configRevisionId)}
                            />
                        </>
                    }
                    note={now.approvalsRequired > 0 ? t('releases.approvalNote') : undefined}
                    asking={{
                        request: {
                            releaseId: release.id,
                            releaseRevision: release.revision,
                            actionId: now.id,
                            environmentId: environment?.id ?? null,
                            rev: current.configRevisionId
                        },
                        key,
                        confirm: now.confirm?.kind === 'dialog' ? now.confirm.headerValue : undefined,
                        words: now.confirm?.kind === 'typed' ? now.confirm : undefined,
                        warnings: now.warnings,
                        reasonRequired: now.reasonRequired,
                        danger: isDanger(now),
                        titled: true,
                        organizationId: organization.id,
                        project: project.slug,
                        viewerId: organization.viewer,
                        viewerEmail: user.email,
                        fields: now.inputs,
                        label: now.label,
                        tag: release.tag,
                        environment: environment?.name
                    }}
                    unavailable={offer || untold ? undefined : gone ? gone.text : t('releases.unavailable')}
                    unavailableLang={offer || untold ? undefined : gone?.lang}
                    blockedWhy={
                        organization.stopped ? (
                            <p className="text-sm">{t('releases.stopped')}</p>
                        ) : behind ? (
                            <p className="text-sm">{t('releases.behind')}</p>
                        ) : untold ? (
                            <p className="text-sm">{t('releases.untold')}</p>
                        ) : (
                            now.blocked && <Why blocked={now.blocked} />
                        )
                    }
                    mismatch={t('releases.mismatch')}
                    blockedCode={
                        organization.stopped || behind
                            ? undefined
                            : offer
                              ? offer.blocked?.code
                              : place.blocked || untold
                                ? undefined
                                : 'run.unavailable'
                    }
                    readAt={dataUpdatedAt}
                    statusOf={(id) => runs?.items.find((run) => run.id === id)?.status}
                    onUnsure={(unsure) => {
                        const action = actionAt(environment, pressed.id)
                        setLost((held) => {
                            const others = held.filter((mark) => mark.key !== key)

                            return unsure ? [...others, { key, action }] : others
                        })
                    }}
                    onRefused={(refusal) => {
                        askAgain(refusal)
                        // Told to wait: only what the buttons need is read again.
                        if (refusal instanceof ApiError && refusal.status === 429) {
                            readActions()
                        } else {
                            readActions()
                            lookForRun()
                            readRelease()
                        }
                    }}
                    onStarted={() => {
                        setOpen((held) => held && { ...held, started: true })
                        // The person has a run of this action: what came of an earlier press is asked no more.
                        const action = actionAt(environment, pressed.id)
                        setLost((held) => held.filter((mark) => mark.action !== action))
                        onChanged()
                    }}
                    onBusy={setBusy}
                    onClose={() => {
                        if (isLost(key)) lookForRun()
                        setOpen(null)
                        // Back to the button that opened it, or to the panel where that one is not listed
                        // any more.
                        if (offer) {
                            setReturned({ environmentId: environment?.id ?? null, actionId: pressed.id })
                        } else {
                            panel.current?.focus()
                        }
                    }}
                />
            </OpenForm>
        )
    }

    /** What succeeded last in an environment, whichever release it was of. */
    const stood = ({ environment, lastSucceeded }: ActionPlace) => {
        if (!environment) return null
        if (!lastSucceeded) return <span>{t('releases.nothingSucceeded')}</span>
        const { run, release: last } = lastSucceeded
        const label = last.tag ?? last.version
        const past = otherBuild(run, build)

        return (
            <>
                <span>{t('releases.lastSucceeded')}</span>
                {last.id === release.id ? (
                    <span className="name">
                        {past !== undefined
                            ? t('releases.thisReleaseBuild', { build: past })
                            : t('releases.thisRelease')}
                    </span>
                ) : label === null ? (
                    // Grant does not have it, so there is no page of it to go to.
                    <span className="name">{t('releases.releaseNotHave')}</span>
                ) : (
                    <Link
                        to="/projects/$project/releases/$releaseId"
                        params={{ project: project.slug, releaseId: last.id }}
                        className="name underline"
                    >
                        {label}
                    </Link>
                )}
                <time dateTime={run.finishedAt}>{ageText(run.finishedAt, now)}</time>
            </>
        )
    }

    function press(place: ActionPlace, offer: ActionOffer) {
        if (!data) return
        hold()
        setMissing(undefined)
        // What has no environment is beside the line, and leaves the station as it was chosen.
        if (place.environment) setChosen(place.environment.id)
        setSeen({ place, at: data.places.indexOf(place) })
        // The form this one takes the place of may have been the unsure one.
        if (open && isLost(open.key)) lookForRun()
        // A focus still owed to a button is not to be taken from this form.
        setReturned(null)
        setOpen({
            environment: place.environment,
            offer,
            key: newKey(),
            releaseRevision: data.releaseRevision,
            configRevisionId: data.configRevisionId
        })
    }

    function placeOf(place: ActionPlace) {
        const mine = open && sameEnvironment(place.environment, open.environment) ? open : undefined
        // The form says itself why its action is gone, the environment's reason with it.
        const toldByForm = mine && !mine.started && !place.actions.some((each) => each.id === mine.offer.id)

        const id = place.environment?.id
        const forked = id !== undefined && layout.forked.has(id)
        // The name over the form is the one on its button.
        const titled =
            mine && ((!mine.started && place.actions.find((each) => each.id === mine.offer.id)) || mine.offer)
        // Beside an upright line the form may be out of sight: the buttons wait, as they do where it is seen.
        const waits = formAt !== undefined && id !== undefined && id !== formAt

        return (
            <Place
                key={id ?? ''}
                place={toldByForm ? { ...place, blocked: null } : place}
                held={organization.stopped || behind || busy}
                focus={
                    returned && returned.environmentId === (place.environment?.id ?? null)
                        ? returned.actionId
                        : null
                }
                onFocused={() => setReturned(null)}
                unconfirmed={(actionId) =>
                    lost.some((mark) => mark.action === actionAt(place.environment, actionId))
                }
                latest={id === undefined ? undefined : (latest.get(id) ?? (complete ? null : undefined))}
                build={build}
                now={now}
                waitsFor={waits ? open?.environment?.name : undefined}
                here={
                    mine ? (
                        <>
                            <h4 className="place__press">
                                {titled?.label} <span className="inline-block max-w-full">{release.tag}</span>
                            </h4>
                            {stood(place)}
                        </>
                    ) : (
                        stood(place)
                    )
                }
                layout={
                    id === undefined
                        ? undefined
                        : {
                              leading: place.environment?.order === firstStep,
                              // A place with a form in it stands, and so do the others then.
                              row:
                                  openColumn === undefined &&
                                  !mine &&
                                  (layout.shape === 'one' || (layout.shape === 'fork' && forked)),
                              forked,
                              at: layout.at.get(id),
                              beside: layout.shape === 'upright',
                              hidden: layout.shape === 'upright' && id !== selected,
                              className:
                                  layout.shape === 'row' && !forked && id === first
                                      ? 'place--first-on-phone'
                                      : undefined
                          }
                }
                onPress={(offer) => press(place, offer)}
            >
                {mine ? form(mine, place) : undefined}
            </Place>
        )
    }

    return (
        <section ref={panel} tabIndex={-1} aria-label={t('releases.actionsSection')} className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                <h2 className="text-xl font-medium">{t('releases.whereNext')}</h2>
                {/* Keeps the focus while it is off: any release or run of the project may set it reading. */}
                <Button
                    size="s"
                    variant="quiet"
                    className="underline"
                    disabled={isFetching || organization.stopped}
                    onClick={() => {
                        onChanged()
                        readRelease()
                    }}
                >
                    {t('releases.readAgain')}
                </Button>
            </div>
            {!data && !error && !organization.stopped && <p>{t('releases.readingActions')}</p>}
            {/* Always there, so that what appears in it is read out. */}
            <p role="status" className={missing ? 'note note--care' : 'sr'}>
                {missing &&
                    t(missing.key === 'missingGone' ? 'releases.missingGone' : 'releases.missingIncomplete')}
            </p>
            <ErrorNote error={error} />
            <ErrorNote error={releaseError} />
            {behind && (
                <p role="status" className="text-sm">
                    {t('releases.buildBehind')}
                </p>
            )}
            {data?.incomplete && (
                <p role="alert" className="note note--care">
                    <WarnIcon />
                    <span lang={short?.lang}>{short?.text}</span>
                </p>
            )}
            {forbidden && (
                <div id="actions-forbidden" className="note">
                    <InfoIcon />
                    <p>
                        <Titled said={forbidden} />
                    </p>
                </div>
            )}
            {/* What is missing may be all there is: then only that is said. */}
            {data && nothing && !data.incomplete && (
                <Note title={t('releases.noActionOffered')}>
                    <Trans
                        ns="operate"
                        i18nKey="releases.noActionBody"
                        values={{
                            link: (
                                <Link
                                    to="/projects/$project"
                                    params={{ project: project.slug }}
                                    className="underline"
                                >
                                    {t('releases.configuration')}
                                </Link>
                            )
                        }}
                    />
                </Note>
            )}
            {placed.length > 0 && (
                <Places
                    shape={layout.shape}
                    columns={layout.columns}
                    rows={layout.rows}
                    open={openColumn}
                    stations={
                        layout.shape === 'upright' && (
                            <Stations
                                label={t('releases.places')}
                                onChoose={(id) => {
                                    hold()
                                    setChosen(id)
                                    setBrought({ id })
                                }}
                                stations={placed.map((place) => {
                                    const { id, name, color } = place.environment
                                    const run = latest.get(id)
                                    const past = otherBuild(run, build)

                                    return {
                                        id,
                                        name,
                                        color,
                                        gate:
                                            place.environment.order === firstStep
                                                ? undefined
                                                : gateOf(place, t),
                                        selected: id === selected,
                                        status: (
                                            <>
                                                {id === formAt && id !== selected && t('releases.formOpen')}
                                                {run?.releaseRevision === build ? (
                                                    <StatusStamp run={run.status} />
                                                ) : (
                                                    <>
                                                        {id === upNext &&
                                                            (run
                                                                ? t('releases.nextWithRun')
                                                                : t('releases.next'))}
                                                        {run ? (
                                                            <>
                                                                <StatusStamp run={run.status} />
                                                                {past !== undefined &&
                                                                    t('releases.ofBuildSpace', {
                                                                        build: past
                                                                    })}
                                                            </>
                                                        ) : (
                                                            id !== upNext &&
                                                            complete &&
                                                            t('releases.notRunYet')
                                                        )}
                                                    </>
                                                )}
                                            </>
                                        )
                                    }
                                })}
                            />
                        )
                    }
                >
                    {placed.map(placeOf)}
                </Places>
            )}
            {loose && placeOf(loose)}
        </section>
    )
}

/** Takes the focus the pressed button held, without being on the button that runs. */
function OpenForm({ children }: { children: ReactNode }) {
    const here = useRef<HTMLDivElement>(null)

    useEffect(() => here.current?.focus(), [])

    return (
        <div ref={here} tabIndex={-1}>
            {children}
        </div>
    )
}
