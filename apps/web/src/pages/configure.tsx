// SPDX-License-Identifier: Apache-2.0
// The room the builder's pages share (04 §3): one draft, saved by itself, under the bar that says where it
// stands. The pages under /projects/$project/configure read and change it through `useBuilder`.

import { useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, Outlet, useBlocker, useNavigate, useParams } from '@tanstack/react-router'
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ApiError, type ConfigCheck, type Me } from '../api.ts'
import { startingDocument, useProjectDraft } from '../draft-data.ts'
import { browserCheck, type Located, located } from '../draft-issues.ts'
import { refusedTargets } from '../draft-refusal.ts'
import { type DraftPorts, DraftSaver, type DraftState, documentOf, type Stored } from '../draft-saver.ts'
import { said } from '../notice.ts'
import { OrgGate, type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { AccessNote } from '../project-access-note.tsx'
import { ErrorNote } from '../ui.tsx'
import { DraftBar, type UnfinishedWord, why } from './draft-bar.tsx'
import {
    actionRulesChunk,
    environmentsChunk,
    releaseTypeChunk,
    releaseTypesChunk,
    ruleChunk,
    rulesChunk
} from './lazy-page.tsx'

/** What a check of the stored draft answers when that version is not the open one any more. */
const NOT_THAT_DRAFT = [
    'config.draft_conflict',
    'config.draft_discarded',
    'config.draft_published',
    'config.no_draft'
]

const versionOf = (stored: Stored) => (stored.draft ? stored.etag : stored.revisionId)

export interface Builder {
    project: string
    /** Who asks, for what a page of the builder reads besides the draft. */
    organization: string
    /** The person, as a passkey confirmation must be of them. */
    viewer: string
    /** The organization takes no more requests from this page. */
    stopped: boolean
    archived: boolean
    client: ReturnType<typeof useProjectDraft>['client']
    /** The configuration as the person sees it: the draft with what is not saved yet. */
    document: unknown
    /** What is published, to mark what differs; undefined before the first publish. */
    published: unknown
    canEdit: boolean
    /** Has the permission, whether or not the draft can be changed now. */
    canConfigure: boolean
    /** What the server holds, once it holds all of this: what a tool of the server can be asked about. */
    saved?: { draft: boolean; version: string } | undefined
    /** Of the server's last check while nothing changed since it, else of the browser's. */
    issues: Located[]
    edit: DraftSaver['edit']
    /** Saves what waits now; false where that cannot be done for the time being. */
    flush: DraftSaver['flush']
    /** Why something on the page is not in the draft, such as a row not filled in; undefined once all is. */
    setUnfinished: (why: UnfinishedWord | undefined) => void
    /** How often what was not saved has been dropped: what a page holds of its own starts over then. */
    drops: number
}

const BuilderContext = createContext<Builder | null>(null)

export function useBuilder() {
    const builder = useContext(BuilderContext)
    if (!builder) throw new Error('useBuilder is for the pages under /projects/$project/configure')
    return builder
}

/** While there is a reason, the bar gives it, and leaving the page asks. */
export function useUnfinished(why: UnfinishedWord | undefined) {
    const { setUnfinished } = useBuilder()

    useEffect(() => {
        if (!why) return

        setUnfinished(why)
        return () => setUnfinished(undefined)
    }, [why, setUnfinished])
}

/** The builder's address by itself holds no page: it goes on to the first of them. */
export function ConfigureIndex() {
    const { project } = useBuilder()
    return <Navigate to="/projects/$project/configure/actions" params={{ project }} replace />
}

export function ConfigureLayout() {
    const { t } = useTranslation('build')
    const { project } = useParams({ strict: false }) as { project: string }

    // Fetched while there is a connection, for the page to open without one and after an upgrade.
    useEffect(() => {
        environmentsChunk.preload()
        releaseTypesChunk.preload()
        releaseTypeChunk.preload()
        rulesChunk.preload()
        ruleChunk.preload()
        actionRulesChunk.preload()
    }, [])

    return (
        <OrgGate title={t('builder.projectTitle', { project })} wide ownHeading>
            {(me, organization) => (
                <DraftRoom key={project} project={project} me={me} organization={organization} />
            )}
        </OrgGate>
    )
}

interface RoomProps {
    project: string
    me: Me
    organization: PinnedOrganization
}

/** Reads what the saver starts from, once for each visit. */
function DraftRoom(props: RoomProps) {
    const { t } = useTranslation('build')
    const data = useProjectDraft(props.project, props.me, props.organization)
    const { access, canConfigure, meta, projects, published, open, found } = data
    const [start, setStart] = useState<Stored | null>(null)
    const unpublished = (now: typeof published.data): Stored => {
        const project = found ?? { slug: props.project, name: props.project }
        const document =
            now || canConfigure
                ? startingDocument(now, meta.data?.configSchemaVersion as number, project)
                : undefined

        return { draft: null, document, revisionId: now?.revisionId ?? null }
    }
    // Read for this visit: an answer kept from an earlier one may be of a draft changed since.
    const read =
        access.state === 'known' &&
        published.isFetchedAfterMount &&
        published.isSuccess &&
        (!canConfigure || (open.isFetchedAfterMount && open.isSuccess))
    // The starter a draft may have been made on needs both, published or not.
    const ready = read && meta.isSuccess && projects.isSuccess
    const failed = published.error ?? meta.error ?? projects.error ?? (canConfigure ? open.error : null)
    const draft = canConfigure ? open.data : null
    // Nothing to start from: nothing published to look at, or no project to name a first draft after.
    const nothing = ready && !draft && !published.data && (!canConfigure || !found)

    // Once started it stays, whatever changes: what was typed is in it.
    if (!start && ready && !nothing) setStart(draft || unpublished(published.data))

    if (!start) {
        return (
            <>
                <h1 className="title">{t('builder.configuration')}</h1>
                <AccessNote access={access} unknown={t('builder.noRoles')} besides={failed} />
                {failed ? (
                    <ErrorNote error={failed}>
                        <button
                            type="button"
                            className="underline"
                            onClick={() => {
                                void published.refetch()
                                void meta.refetch()
                                void projects.refetch()
                                if (canConfigure) void open.refetch()
                            }}
                        >
                            {t('builder.tryAgain')}
                        </button>
                    </ErrorNote>
                ) : !nothing ? (
                    (access.state === 'loading' || access.state === 'known') && <p>{t('builder.loading')}</p>
                ) : canConfigure ? (
                    <p>
                        <Trans
                            i18nKey="builder.notInList"
                            ns="build"
                            values={{
                                link: (
                                    <Link to="/projects" className="underline">
                                        {t('builder.projects')}
                                    </Link>
                                )
                            }}
                        />
                    </p>
                ) : (
                    <p>{t('builder.nothingPublished')}</p>
                )}
            </>
        )
    }

    return <Room {...props} data={data} start={start} unpublished={unpublished} />
}

type Data = ReturnType<typeof useProjectDraft>

function Room({
    start,
    data,
    unpublished,
    ...props
}: RoomProps & {
    start: Stored
    data: Data
    unpublished: (published: Data['published']['data']) => Stored
}) {
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const { client, configKey, keep } = data
    const [saver, setSaver] = useState<DraftSaver | null>(null)
    // As it is now, for the ports: a role can be given or taken while the room is open.
    const canConfigure = useRef(data.canConfigure)
    canConfigure.current = data.canConfigure

    // Made once: what the ports use of the page does not change while it is open.
    // biome-ignore lint/correctness/useExhaustiveDependencies: a saver per room, from what it started on
    useEffect(() => {
        const ports: DraftPorts = {
            save: (document, from) =>
                client.saveDraft(props.project, document, from).catch((error: unknown) => {
                    askAgain(error)
                    throw error
                }),
            // Someone who may only look is refused the draft, so it is not asked for.
            open: async () => (canConfigure.current ? client.draft(props.project) : null),
            published: async () => {
                const now = await client.config(props.project)
                queryClient.setQueryData(configKey, now)
                return unpublished(now)
            },
            madeOn: async (id) =>
                id === null
                    ? documentOf(unpublished(null))
                    : (await client.revisionDocument(props.project, id)).document,
            fate: (id) =>
                client.revisionDocument(props.project, id).then(
                    () => 'published' as const,
                    (error: unknown) => {
                        if (error instanceof ApiError && error.code === 'not_found') return 'discarded'
                        throw error
                    }
                ),
            holds: (stored) => void keep(stored.draft ? stored : null),
            now: () => Date.now()
        }
        const made = new DraftSaver(start, ports)

        setSaver(made)
        return () => made.dispose()
    }, [])

    return saver ? <Live {...props} data={data} saver={saver} unpublished={unpublished} /> : null
}

function Live({
    project,
    me,
    organization,
    data,
    saver,
    unpublished
}: RoomProps & {
    data: Data
    saver: DraftSaver
    unpublished: (published: Data['published']['data']) => Stored
}) {
    const { t } = useTranslation('build')
    const navigate = useNavigate()
    const askAgain = useAskAgainWhenRefused()
    const { canConfigure, client, open, published } = data
    const state: DraftState = useSyncExternalStore(saver.subscribe, () => saver.state)
    const [checked, setChecked] = useState<{ etag: string; result: ConfigCheck } | null>(null)
    const [busy, setBusy] = useState(false)
    const [unfinished, setUnfinished] = useState<UnfinishedWord>()
    const [drops, setDrops] = useState(0)
    // What is typed while the server checks would not be in what it found.
    const [reviewing, setReviewing] = useState(false)
    const [failure, setFailure] = useState<{ error: unknown; version: unknown } | null>(null)

    // A save that waits for typing to stop goes now. Only what still cannot be saved is asked about.
    useBlocker({
        shouldBlockFn: async ({ current, next }) => {
            // What the draft has not taken is on its page alone, which any other page leaves behind.
            const lost = unfinished !== undefined && next.pathname !== current.pathname
            if (lost && !window.confirm(t('builder.leaveUnfinished', { why: t(unfinished) }))) return true

            const room = `/projects/${project}/configure`
            const stays = next.pathname === room || next.pathname.startsWith(`${room}/`)
            if (!saver.state.unsaved || stays) return false

            return !(await saver.flush()) && !window.confirm(t('builder.leaveUnsaved'))
        },
        enableBeforeUnload: () => saver.state.unsaved || unfinished !== undefined
    })

    // What the queries read in the background goes to the saver, which decides what it says.
    // biome-ignore lint/correctness/useExhaustiveDependencies: on a new read of the draft, with what is so then
    useEffect(() => {
        if (canConfigure && open.data) saver.adopt(open.data)
        else if (canConfigure && saver.state.stored.draft) saver.adopt(unpublished(published.data))
    }, [open.data, saver])
    // biome-ignore lint/correctness/useExhaustiveDependencies: on a new read of what is published
    useEffect(() => {
        if (!saver.state.stored.draft) saver.adopt(unpublished(published.data))
    }, [published.data, saver])

    const { stored, held } = state
    const fresh = !state.unsaved && checked && stored.draft && checked.etag === stored.etag
    const result = fresh ? checked.result : null
    const local = useMemo(() => browserCheck(state.document), [state.document])
    // A save refused for a target shows it where it is, as a check would.
    const refused = useMemo(() => refusedTargets(state.error), [state.error])
    const issues = useMemo(
        () =>
            located(state.document, [
                ...refused,
                ...(result ? [...result.errors, ...result.warnings] : local)
            ]),
        [state.document, refused, result, local]
    )
    const canEdit =
        canConfigure &&
        !organization.stopped &&
        !state.busy &&
        !reviewing &&
        held !== 'pending_approval' &&
        held !== 'forbidden'
    const builder: Builder = {
        project,
        organization: organization.id,
        viewer: me.user.id,
        stopped: organization.stopped,
        archived: data.found?.archived === true,
        client,
        document: state.document,
        published: published.data?.document,
        canEdit,
        canConfigure,
        saved: state.unsaved
            ? undefined
            : { draft: stored.draft !== null, version: String(versionOf(stored)) },
        issues,
        edit: (...change) => saver.edit(...change),
        flush: saver.flush,
        setUnfinished,
        drops
    }

    // Said until something else is done, or the saver holds another version than it was about.
    const error = failure && failure.version === versionOf(stored) ? failure.error : null
    const fail = (error: unknown) => setFailure({ error, version: versionOf(saver.state.stored) })
    /** One thing asked for from the bar at a time, and what it failed with said there. */
    const act = (step: () => Promise<unknown>) => async () => {
        setBusy(true)
        setFailure(null)

        try {
            await step()
        } catch (caught) {
            fail(caught)
            askAgain(caught)
        } finally {
            setBusy(false)
        }
    }
    /** The server's check of the draft as it stands, once everything is saved. */
    const check = async (again = true) => {
        const all = await saver.flush()
        const now = saver.state.stored
        if (!all || !now.draft) return null

        try {
            const answer = await client.checkStoredDraft(project, now.etag)
            setChecked({ etag: now.etag, result: answer })
            return { draft: now.draft, result: answer }
        } catch (caught) {
            const moved = caught instanceof ApiError && NOT_THAT_DRAFT.includes(caught.code)
            if (!again || !moved) throw caught

            await saver.reread()
            // With no draft left to check, why is what to say.
            if (!saver.state.stored.draft) throw caught
            return check(false)
        }
    }
    const review = async () => {
        setReviewing(true)
        await publishing().finally(() => setReviewing(false))
    }
    const publishing = async () => {
        if (!(await saver.flush())) return

        // Publishing checks again, so a check that cannot be had now does not keep anyone from it.
        const found = await check().then(
            (checkedNow) =>
                checkedNow && {
                    notice: said('build:builder.checkedBeforeReview'),
                    findings: {
                        draftId: checkedNow.draft.id,
                        draftVersion: checkedNow.draft.draftVersion,
                        errors: checkedNow.result.errors,
                        warnings: checkedNow.result.warnings
                    }
                },
            (caught: unknown) => {
                // Gone meanwhile: there is nothing to go and publish.
                if (!saver.state.stored.draft) throw caught
                return { notice: said('build:builder.checkFailed', { why: why(caught) }) }
            }
        )

        await navigate({ to: '/projects/$project', params: { project }, state: found ?? {} })
    }
    const remove = (etag: string) =>
        client.discardDraft(project, etag).catch(async (caught: unknown) => {
            const code = caught instanceof ApiError ? caught.code : undefined
            // Discarded already is what was asked for, unless another has been opened since.
            const gone = code === 'config.no_draft' || code === 'config.draft_discarded'
            if (!gone || (await client.draft(project))) throw caught
        })
    const discard = async () => {
        // As on the screen when the question is asked: nobody's later work is thrown away unseen.
        const asked = saver.state
        const question = asked.stored.draft ? t('builder.discardDraft') : t('builder.discardUnsaved')
        if (!window.confirm(question)) return

        await saver
            .drop(async (now) => {
                // A save of our own that was on its way goes with the rest.
                const seen = asked.status === 'saving' ? now : asked.stored
                if (seen.draft) await remove(seen.etag)
            })
            .catch(async (caught: unknown) => {
                // Changed meanwhile: it is read, to be looked at before it is discarded.
                await saver.reread()
                throw caught
            })
        setDrops((was) => was + 1)
    }

    return (
        <BuilderContext.Provider value={builder}>
            <DraftBar
                project={project}
                state={state}
                unfinished={unfinished}
                published={published.data ?? null}
                canConfigure={canConfigure}
                stopped={organization.stopped}
                check={result}
                local={local}
                busy={busy || state.busy}
                error={error}
                onRetry={() => {
                    setFailure(null)
                    void saver.retry()
                }}
                onCheck={act(() => check())}
                onDiscard={act(discard)}
                onReview={act(review)}
                onReopen={act(async () => saver.reopen())}
                onDrop={act(async () => {
                    await saver.drop()
                    setDrops((was) => was + 1)
                })}
                onTake={(conflict) => {
                    const refused = saver.take(conflict)
                    if (refused === undefined) setFailure(null)
                    else {
                        const error = new Error(refused)
                        fail(Object.assign(error, { terms: { ns: 'build' as const, key: refused } }))
                    }
                }}
                onDismiss={(conflict) => {
                    setFailure(null)
                    saver.dismiss(conflict)
                }}
            />
            <Outlet />
        </BuilderContext.Provider>
    )
}
