// SPDX-License-Identifier: Apache-2.0
// A project's configuration (09 §13.3, 03 §19): what is published, and the one shared draft written as a
// JSON document, checked, published, or sent for approval when it can affect a protected environment
// (12 §17). The builder screens of 04 replace the JSON editor later; this page is how a project gets its
// first published configuration until then.

import { Note, Button as UiButton } from '@grantgate/ui'
import type { Words } from '@grantgate/words'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
    type HistoryState,
    Link,
    useBlocker,
    useNavigate,
    useParams,
    useRouterState
} from '@tanstack/react-router'
import type { TOptions } from 'i18next'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    ApiError,
    type apiFor,
    type ConfigCheck,
    type ConfigIssue,
    type Draft,
    type Me,
    retryUnlessRefused
} from '../api.ts'
import { printable } from '../channel-edits.ts'
import { requireFiniteConfigNumbers, requireStorableText } from '../config-json.ts'
import { type Loaded, startingDocument, useProjectDraft } from '../draft-data.ts'
import { draftSentence, refusedTargets, saidOfDraft } from '../draft-refusal.ts'
import { termsHint, termsWord } from '../error-text.ts'
import type { ErrorTerms, SettingsErrorWord } from '../error-words.ts'
import { HelpButton } from '../help-button.tsx'
import { currentLocale } from '../i18n.ts'
import { type Notice, noticeText, said } from '../notice.ts'
import { OrgGate, type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { AccessNote } from '../project-access-note.tsx'
import { shownWords } from '../server-words.ts'
import { type Confirmation, ErrorNote, Issues } from '../ui.tsx'
import { Printed } from './printed.tsx'
import { ArchiveProject } from './project-archive.tsx'
import { ProjectNotes } from './releases.tsx'
import { RevisionHistory } from './revision-history.tsx'
import { SetupChecklist, type SetupControls } from './setup-checklist.tsx'
import { timeText } from './shown.ts'

declare module '@tanstack/react-router' {
    interface HistoryState {
        /** What the page just did, carried to the project's new URL after a rename. */
        notice?: Notice | string
        /** What an import found in the draft it made, shown with its notice. */
        findings?: { draftId: string; draftVersion: number; errors: ConfigIssue[]; warnings: ConfigIssue[] }
        /** Edits set aside and not yet dismissed, carried with it. */
        kept?: string[]
        /** The texts of drafts discarded before, carried with it. */
        discarded?: string[]
    }
}

/**
 * Two loads of the open revision show the same thing: the same version in the same state. Submitting one
 * for approval keeps its version, so the ETag alone would miss it.
 */
const sameLoad = (a: Loaded | null | undefined, b: Loaded | null | undefined) =>
    (a ?? null) === (b ?? null) || (a?.etag === b?.etag && a?.draft.status === b?.draft.status)

const pretty = (document: unknown) => JSON.stringify(document, null, 2)
const when = (iso: string | null) => (iso ? timeText(iso) : '')
/** The slug a document gives its project when published (03 §5). */
const slugOf = (document: unknown) =>
    (document as { project?: { slug?: unknown } } | null)?.project?.slug as string | undefined

/** Answers that mean the page shows an older state than the server's: loading the latest helps. */
const STALE = [
    'config.draft_conflict',
    'config.draft_discarded',
    'config.draft_published',
    'config.pending_approval',
    'config.no_draft',
    'not_found'
]
/** The longest reason the server keeps for sending a revision back (UTF-16 units, as `maxLength` counts). */
const REASON_LIMIT = 2000

/** This page's own controls, which the setup checklist moves focus to by id. */
const CHECKLIST_CONTROLS = {
    editor: 'configuration-editor',
    opener: 'configuration-draft-opener',
    publish: 'configuration-publish',
    problems: 'configuration-problems',
    check: 'configuration-check'
} satisfies SetupControls

/** Where the page stood when the server refused: it decides what the person can do about it. */
type Standing = 'approving' | 'drafting' | 'starting'

/**
 * The server's words, for someone using this page rather than the API: what happened, and which control on
 * the page fixes it. Answers with nothing page-specific to say are shown as they are.
 */
function forPeople(caught: unknown, standing: Standing, dirty: boolean): unknown {
    if (!(caught instanceof ApiError)) {
        return caught
    }

    const say = (
        key: SettingsErrorWord,
        hintKey?: SettingsErrorWord,
        values?: Record<string, unknown>,
        hintValues?: Record<string, unknown>
    ) => {
        const error = new ApiError(caught.status, caught.code, '', undefined, caught.body)

        return Object.assign(error, { saidKey: key, saidValues: values, hintKey, hintValues })
    }

    // What became of the draft, where the refusal is about it.
    const became = draftSentence(caught) as SettingsErrorWord

    // The draft read was closed. With a version, another has been opened since, which may lack the change.
    const closed = (how: 'discarded' | 'published') => {
        const saidKey = became

        if (caught.body.draftVersion === undefined) {
            return say(saidKey, dirty ? 'config.error.reloadDirty' : 'config.error.reload')
        }

        if (standing === 'approving') {
            return say(saidKey, dirty ? 'config.error.reloadDirty' : 'config.error.reload')
        }

        if (how === 'discarded') {
            return dirty
                ? say(saidKey, 'config.error.reloadCheck', undefined, {
                      reloadKey: 'config.error.reloadDirty'
                  })
                : say(saidKey, 'config.error.copyFirst')
        }

        return say(saidKey, 'config.error.reloadAdd', undefined, {
            reloadKey: dirty ? 'config.error.reloadDirty' : 'config.error.reload'
        })
    }

    switch (caught.code) {
        case 'config.no_draft':
            return say(became, 'config.error.draftGoneHint')
        case 'config.draft_discarded':
            return closed('discarded')
        case 'config.draft_published':
            return closed('published')
        case 'config.draft_conflict':
            // With no version, the draft read is gone; with one, it moved on (or was opened meanwhile).
            // Whoever was starting one finds it started, not changed.
            return standing === 'starting' && caught.body.draftVersion !== undefined
                ? say('config.error.startedElsewhere', 'config.error.startedElsewhereHint')
                : say(became, dirty ? 'config.error.reloadDirty' : 'config.error.reload')
        case 'config.pending_approval':
            return say(became, 'config.error.pendingHint')
        case 'config.target_refused':
            return say(became)
        case 'config.unacknowledged_warnings':
            return say('config.error.warnings', 'config.error.warningsHint')
        case 'config.unconfirmed_values':
            return say('config.error.values', 'config.error.valuesHint')
        case 'config.rebase_required':
            if (standing === 'starting') {
                return say(became, 'config.error.rebaseStartingHint')
            }

            return standing === 'approving'
                ? say('config.error.rebaseApproving', 'config.error.rebaseApprovingHint')
                : say('config.error.rebaseDrafting', 'config.error.rebaseDraftingHint')
        case 'auth.organization_changed':
            return say('config.error.organizationChanged', 'config.error.organizationChangedHint')
        case 'auth.step_up_required':
            return say('config.error.stepUp', 'config.error.stepUpHint', {
                actionKey: standing === 'approving' ? 'config.error.approving' : 'config.error.publishing'
            })
        case 'auth.unauthenticated':
            return say('config.error.sessionEnded', 'config.error.sessionEndedHint')
        case 'config.invalid':
            // Whoever approves cannot change the revision; its author can.
            return standing === 'approving'
                ? say('config.error.invalidApproving', 'config.error.invalidHint', {
                      message: caught.message
                  })
                : caught
        default:
            return caught
    }
}

/** The page's own refusal, translated where it is shown from the keys it keeps. */
function ConfigErrorNote({ error, confirm }: { error: unknown; confirm?: Confirmation }) {
    const { t } = useTranslation('settings')

    if (error instanceof ApiError && 'saidKey' in error) {
        const said = error as ApiError & {
            saidKey: SettingsErrorWord
            saidValues?: Record<string, unknown>
            hintKey?: SettingsErrorWord
            hintValues?: Record<string, unknown>
            hintText?: string
            detailTerms?: ErrorTerms
            hintTerms?: ErrorTerms
        }

        const saidValues = { ...said.saidValues }
        if (
            saidValues.notice !== null &&
            typeof saidValues.notice === 'object' &&
            !Array.isArray(saidValues.notice)
        ) {
            saidValues.notice = noticeText(saidValues.notice as Notice)
        }
        if (said.detailTerms) saidValues.detail = termsWord(said.detailTerms)
        // The server's sentence among the page's own is said in the page's language where it is named.
        if (typeof saidValues.message === 'string') {
            const words = said.body.words as Words | undefined

            saidValues.message = shownWords(words, 'detail', saidValues.message).text
        }
        if (typeof saidValues.actionKey === 'string') {
            saidValues.action = String(t(saidValues.actionKey as SettingsErrorWord))
            delete saidValues.actionKey
        }
        const hintValues = { ...said.hintValues }
        if (typeof hintValues.reloadKey === 'string') {
            hintValues.reload = String(t(hintValues.reloadKey as SettingsErrorWord))
            delete hintValues.reloadKey
        }

        return (
            <ErrorNote
                error={{
                    code: said.code,
                    status: said.status,
                    body: said.body,
                    message: String(t(said.saidKey, saidValues as TOptions)),
                    hint: said.hintTerms
                        ? termsHint(said.hintTerms)
                        : said.hintKey && !said.hintText
                          ? String(t(said.hintKey, hintValues as TOptions))
                          : said.hintText
                }}
                confirm={confirm}
            />
        )
    }

    return <ErrorNote error={error} confirm={confirm} />
}

export function ProjectConfig() {
    const { t } = useTranslation('settings')
    const { project } = useParams({ from: '/projects/$project' })

    return (
        <OrgGate title={t('config.title', { project })} wide>
            {/* One editor per URL: a rename moves to another, and carries what must survive (notice, kept).
                The gate keeps the organization across it. */}
            {(me, organization) => (
                <ProjectPage key={project} project={project} me={me} organization={organization} />
            )}
        </OrgGate>
    )
}

/**
 * The configuration page of one project, with the button that archives it. One per URL: a rename moves to
 * another, and carries what must survive (notice, kept). The gate keeps the organization across it.
 */
function ProjectPage({
    project,
    me,
    organization
}: {
    project: string
    me: Me
    organization: PinnedOrganization
}) {
    const [archivedHere, setArchivedHere] = useState(false)
    const noteFocused = useCallback(() => setArchivedHere(false), [])
    const projects = useQuery({
        queryKey: ['projects', organization.id],
        queryFn: organization.client.projects,
        enabled: !organization.stopped
    })
    // Ids compare without case, as the server's do.
    const found = projects.data?.find((each) => each.slug === project || each.id === project.toLowerCase())

    return (
        <>
            <ProjectNotes
                project={project}
                organization={organization}
                saysAccess={false}
                focusNote={archivedHere}
                onNoteFocused={noteFocused}
            />
            <ConfigEditor project={project} me={me} organization={organization} />
            {found && !found.archived && (
                // Another project under this address starts over: no question stays open for it.
                <ArchiveProject
                    key={found.id}
                    project={project}
                    id={found.id}
                    name={found.name}
                    organization={organization}
                    onArchived={() => setArchivedHere(true)}
                />
            )}
        </>
    )
}

function ConfigEditor({
    project,
    me,
    organization
}: {
    project: string
    /** As of the organization the page works in: their role there. */
    me: Me
    organization: PinnedOrganization
}) {
    const { t } = useTranslation('settings')
    const queryClient = useQueryClient()
    const navigate = useNavigate()
    const askAgainWhenRefused = useAskAgainWhenRefused()
    const data = useProjectDraft(project, me, organization)
    const { access, canConfigure, canPublish, client, configKey, draftKey, meta, projects } = data
    const { published, open, found, keep } = data
    const { stopped } = organization
    // The version the editor's text was loaded from. Every action sends its ETag, never that of a newer
    // version fetched in the background, so the server refuses what this person has not seen.
    const [base, setBase] = useState<Loaded | null>(null)
    // Whether the editor took its first version; every later one waits for "Load the latest".
    const [loaded, setLoaded] = useState(false)
    const [text, setText] = useState('')
    const [dirty, setDirty] = useState(false)
    // Edits set aside when the latest version was loaded over them, to copy back.
    const [mine, setMine] = useState<string[]>([])
    // The texts of drafts discarded here, to copy into the next one: the server keeps none of them.
    const [discarded, setDiscarded] = useState<string[]>([])
    // Findings and an acknowledgement belong to the text and version they were made for: an answer that
    // lands after the editor moved on, or a tick given before, says nothing about what is shown now.
    const [check, setCheckFor] = useState<{ key: string; result: ConfigCheck } | null>(null)
    const [acknowledgedFor, setAcknowledgedFor] = useState<string | null>(null)
    // The yes to newly sent values is to one set of them: the code the server gave with those.
    const [confirmedFor, setConfirmedFor] = useState<{ key: string; code: string } | null>(null)
    // The project itself is gone (renamed by a publish, say): loading it again cannot help.
    const [gone, setGone] = useState(false)
    // A reason is written for one revision as it was shown: another one (resubmitted, say) starts empty.
    const [reasonFor, setReasonFor] = useState<{ key: string; text: string } | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [notice, setNotice] = useState<Notice | string | null>(null)
    const [findings, setFindings] = useState<HistoryState['findings']>()
    // What the server says of the draft on this visit: a copy from before may be of one since made.
    const fetched = canConfigure && open.isFetchedAfterMount ? open.data : undefined
    // The page has shown what it read.
    const [opened, setOpened] = useState(false)
    // Where the router has arrived, not where it is going: the location moves before the page for it
    // mounts, and this page must not take (and clear) a notice carried to the next one.
    const arrived = useRouterState({ select: (state) => state.resolvedLocation })
    const carried = arrived?.state.notice
    const carriedKept = arrived?.state.kept
    const carriedDiscarded = arrived?.state.discarded
    const carriedFindings = arrived?.state.findings

    const key = `${base?.etag ?? ''}|${base?.draft.status ?? ''}|${text}`
    const shown = check?.key === key ? check.result : null
    const acknowledged = acknowledgedFor === key
    const setAcknowledged = (value: boolean) => setAcknowledgedFor(value ? key : null)
    const confirmed = confirmedFor?.key === key ? confirmedFor.code : undefined
    const setConfirmed = (code: string | undefined) => setConfirmedFor(code ? { key, code } : null)
    // What an import found belongs, as `check` does, to the text and version it was found in: the draft it
    // made, as that was written.
    const ofImport =
        findings &&
        base?.draft.id === findings.draftId &&
        base.draft.draftVersion === findings.draftVersion &&
        text === pretty(base.draft.document)
            ? findings
            : null
    const revision = `${base?.etag ?? ''}|${base?.draft.status ?? ''}`
    const reason = reasonFor?.key === revision ? reasonFor.text : ''
    const setReason = (value: string) => setReasonFor({ key: revision, text: value })

    // Leaving drops edits not saved and those set aside: ask first, in the page and when the tab closes. The
    // page's own moves (to a renamed project, carrying what it set aside) are not leaving.
    const moving = useRef(false)
    const unsaved = dirty || mine.length > 0 || discarded.length > 0

    useBlocker({
        shouldBlockFn: () => unsaved && !moving.current && !window.confirm(t('config.leaveConfirm')),
        enableBeforeUnload: () => unsaved
    })

    // A notice the page carried here from the project's old URL, shown once: a reload does not repeat it.
    useEffect(() => {
        if (carried || carriedKept || carriedDiscarded) {
            setNotice(carried ?? null)
            setMine(carriedKept ?? [])
            setDiscarded(carriedDiscarded ?? [])
            setFindings(carriedFindings)
            void navigate({ to: '/projects/$project', params: { project }, replace: true, state: {} })
        }
    }, [carried, carriedKept, carriedDiscarded, carriedFindings, navigate, project])

    /** Shows `next` in the editor, forgetting edits, findings and acknowledgements made for the old text. */
    const adopt = async (next: Loaded | null) => {
        await keep(next)
        // One that already landed may hold what someone did since: asking again shows it as newer.
        void queryClient.invalidateQueries({ queryKey: draftKey })
        setLoaded(true)
        setBase(next)
        setText(next ? pretty(next.draft.document) : '')
        setDirty(false)
        setCheckFor(null)
        setAcknowledgedFor(null)
        setConfirmedFor(null)
        void queryClient.invalidateQueries({
            queryKey: ['setup-checklist', organization.id, project, me.user.id]
        })
    }

    // The first version fetched fills the editor. A later one never replaces it unasked, edits or not: an
    // action sends the ETag of what the person read, and the page says that a newer version exists.
    useEffect(() => {
        // Read for this visit, not a cached answer from an earlier one.
        if (loaded || fetched === undefined || !open.isFetchedAfterMount || open.isError) {
            return
        }

        setLoaded(true)
        setBase(fetched)
        setText(fetched ? pretty(fetched.draft.document) : '')
    }, [fetched, loaded, open.isFetchedAfterMount, open.isError])

    // A step refused for want of a confirmation can be sent again after one, while the page still shows
    // what the step was asked over; the page is held still while the passkey is asked for.
    const holds = `${key}\n${reason}\n${acknowledged}\n${confirmed}`
    const lastStep = useRef<{ step: () => Promise<void>; holds: string }>(undefined)
    const [confirming, setConfirming] = useState(false)
    const held = busy || confirming

    async function run(step: () => Promise<void>) {
        lastStep.current = { step, holds }
        // What the editor showed when the step began: findings in its answer belong to that.
        const startedFor = key
        const standing: Standing = !base
            ? 'starting'
            : base.draft.status === 'pending_approval'
              ? 'approving'
              : 'drafting'

        setBusy(true)
        setError(null)
        setNotice(null)
        setFindings(undefined)
        setGone(false)

        try {
            await step()
        } catch (caught) {
            setError(forPeople(caught, standing, dirty))

            askAgainWhenRefused(caught)

            // Someone published meanwhile: what the page shows (and starts drafts from) is out of date.
            if (caught instanceof ApiError && caught.code === 'config.rebase_required') {
                await queryClient.invalidateQueries({ queryKey: configKey })
            }

            // A refused publish says why: the findings are in the answer.
            if (caught instanceof ApiError && Array.isArray(caught.body.warnings)) {
                setCheckFor({
                    key: startedFor,
                    result: {
                        valid: !Array.isArray(caught.body.errors) || caught.body.errors.length === 0,
                        errors: (caught.body.errors as ConfigIssue[] | undefined) ?? [],
                        warnings: caught.body.warnings as ConfigIssue[],
                        confirmProductionValues: caught.body.confirmProductionValues as string | undefined
                    }
                })
            }

            // Not found: the revision, or the project itself? Asking for the project tells them apart.
            if (caught instanceof ApiError && caught.code === 'not_found') {
                try {
                    await client.config(project)
                } catch (again) {
                    setGone(again instanceof ApiError && again.code === 'not_found')
                }
            }
        } finally {
            setBusy(false)
        }
    }

    /**
     * Shows the revision as the server has it after `done` went through. A read that fails says the write
     * did go through, so nobody repeats it.
     */
    const reload = async (done: { notice: Notice }) => {
        try {
            await adopt(await client.draft(project))
        } catch (caught) {
            // Asked again, a refusal reaches the gate through the query cache.
            void queryClient.invalidateQueries({ queryKey: draftKey })
            const terms = caught instanceof ApiError ? caught.terms : undefined
            throw Object.assign(new ApiError(caught instanceof ApiError ? caught.status : 0, 'reload', ''), {
                saidKey: 'config.error.pageCouldNotShow',
                saidValues: { notice: done.notice, detail: (caught as Error).message },
                ...(terms ? { detailTerms: terms } : {}),
                hintKey: 'config.error.reloadPage'
            })
        }

        setNotice(done.notice)
    }

    /**
     * A draft the server stored, as `done` says, though its answer may carry no ETag to go on from (a proxy
     * removed it): the page says it was stored rather than that it failed, so nobody writes it twice.
     */
    const stored = async (write: Promise<Loaded>, done: { notice: Notice }) => {
        try {
            return await write
        } catch (caught) {
            if (caught instanceof ApiError && caught.code === 'etag.missing') {
                void queryClient.invalidateQueries({ queryKey: draftKey })
                throw Object.assign(new ApiError(0, caught.code, '', caught.hint, caught.body), {
                    saidKey: 'config.error.etagMissing',
                    saidValues: { notice: done.notice, detail: caught.message },
                    ...(caught.terms ? { detailTerms: caught.terms, hintTerms: caught.terms } : {}),
                    ...(!caught.terms ? { hintText: caught.hint } : {})
                })
            }

            throw caught
        }
    }

    /** The server's latest, over the editor; edits not saved are kept aside to copy back. */
    const loadLatest = async () => {
        const latest = await client.draft(project)

        // Set aside only once the latest arrived: a failed load leaves the edits where they are. Added to
        // what was set aside before, not over it.
        if (dirty) {
            setMine((kept) => [...kept, text])
        }

        await adopt(latest)
        await queryClient.invalidateQueries({ queryKey: configKey })
    }

    /**
     * After a publish: the draft is gone, the history has a new revision, and the document may have renamed
     * the project.
     */
    const published_ = async (document: unknown, number: number) => {
        const slug = slugOf(document)

        const done = { notice: said('settings:config.publishedNotice', { number }) }

        await adopt(null)
        setNotice(done.notice)
        await queryClient.invalidateQueries({ queryKey: ['projects'] })

        // A URL with the project's id keeps working; one with its old slug does not.
        if (slug && slug !== project && project.toLowerCase() !== found?.id) {
            // The old URL leads nowhere now: replace it rather than leave it to go Back to.
            moving.current = true
            await navigate({
                to: '/projects/$project',
                params: { project: slug },
                replace: true,
                state: {
                    notice: done.notice,
                    ...(mine.length > 0 && { kept: mine }),
                    ...(discarded.length > 0 && { discarded })
                }
            })
            return
        }

        await queryClient.invalidateQueries({ queryKey: configKey })
    }

    /** The editor's text as a document, or an error that says what to fix. */
    const parsed = () => {
        let document: unknown

        try {
            document = JSON.parse(text)
        } catch (caught) {
            throw Object.assign(new ApiError(0, 'json', ''), {
                saidKey: 'config.error.notJson',
                saidValues: { detail: (caught as Error).message }
            })
        }

        if (document === null || typeof document !== 'object' || Array.isArray(document)) {
            throw Object.assign(new ApiError(0, 'json', ''), {
                saidKey: 'config.error.notObject',
                saidValues: { example: '{ "schemaVersion": …, "project": … }' }
            })
        }

        requireFiniteConfigNumbers(document)
        requireStorableText(document)
        return document
    }

    // What was written here and not saved, for the views that cannot edit any more.
    const left = [...(dirty ? [text] : []), ...mine]
    const keptInView = (
        <>
            {left.map((edits, index) => (
                <textarea
                    // biome-ignore lint/suspicious/noArrayIndexKey: kept in the order they were written
                    key={index}
                    readOnly
                    aria-label={t('config.editsNotSaved')}
                    className="input input--code h-48"
                    value={edits}
                />
            ))}
            {discarded.map((each, index) => (
                <textarea
                    // biome-ignore lint/suspicious/noArrayIndexKey: kept in the order they were discarded
                    key={index}
                    readOnly
                    aria-label={t('config.discardedDraft')}
                    className="input input--code h-48"
                    value={each}
                />
            ))}
        </>
    )

    // The gate says why above; nothing here acts any more, and what was written stays to copy. Choosing the
    // organization again picks up where it stopped.
    if (stopped) {
        // With what the page said last: a write that went through just before it stopped, say.
        return (
            <section className="space-y-3">
                {notice && <p role="status">{noticeText(notice)}</p>}
                {/* Nothing can be confirmed for a stopped page: the gate says what to do. */}
                {!(error instanceof ApiError && error.code === 'auth.step_up_required') && (
                    <ConfigErrorNote error={error} />
                )}
                {keptInView}
            </section>
        )
    }

    const historyPanel = !organization.sessionEnded && (
        <RevisionHistory
            key={me.user.id}
            organization={organization}
            project={project}
            viewer={me.user.id}
            publishedId={published.data?.revisionId ?? null}
        />
    )

    const waiting =
        !published.isFetchedAfterMount ||
        access.state === 'loading' ||
        (canConfigure && !open.isFetchedAfterMount)
    if (!waiting && !opened) setOpened(true)

    // The first load only: a read asked for again takes nothing off the page.
    if (waiting && !opened) {
        return (
            <>
                {historyPanel}
                <p>{t('config.loading')}</p>
            </>
        )
    }

    const draft = base?.draft
    const code = error instanceof ApiError ? error.code : undefined
    // A revision published meanwhile is not fixed by loading: the message says what does.
    const stale = !gone && code !== undefined && STALE.includes(code)
    const newer = loaded && fetched !== undefined && !sameLoad(fetched, base)
    // Behind the server: loading is what there is to press, and what acts on the old state loses the ink.
    const behind = stale || newer
    // Not over edits not saved: the step sends what was saved.
    const offersConfirmation = !dirty && lastStep.current?.holds === holds
    // While a passkey is asked for, that button has the ink: publishing again would only be refused.
    const asksPasskey =
        offersConfirmation && code === 'auth.step_up_required' && meta.data?.auth?.passkey === true

    return (
        <>
            {historyPanel}
            <p>
                <Link to="/projects" className="underline">
                    {t('import.projectsLink')}
                </Link>
            </p>
            <ErrorNote error={published.error ?? open.error} />
            <AccessNote
                access={access}
                unknown={t('config.unknownAccess')}
                besides={published.error ?? open.error}
            />
            <ErrorNote error={meta.error} />
            {canConfigure && (
                <SetupChecklist
                    project={project}
                    organization={organization}
                    client={client}
                    viewer={me.user.id}
                    draft={base?.draft.document}
                    published={published.data?.document}
                    controls={CHECKLIST_CONTROLS}
                    version={`${open.data?.etag ?? ''}|${published.data?.revisionId ?? ''}`}
                    canManageAccess={access.permissions?.includes('project.access.manage') === true}
                    hasProblems={
                        !(
                            base?.draft.status === 'pending_approval' &&
                            base.draft.editors.includes(me.user.id)
                        )
                    }
                />
            )}
            {published.data && (
                <p className="lede">
                    {t('config.publishedRevision', {
                        number: published.data.number,
                        when: when(published.data.publishedAt)
                    })}
                </p>
            )}
            {published.data === null && <p className="lede">{t('config.nothingPublished')}</p>}

            {!canConfigure && (
                <>
                    {/* A role that could not be read says nothing of what it allows. */}
                    {access.state === 'known' && <p className="text-sm">{t('config.cannotChange')}</p>}
                    {published.data && <Printed document={published.data.document} />}
                    {/* The role changed while editing: what was written stays to copy. */}
                    {dirty && (
                        <textarea
                            readOnly
                            aria-label={t('config.editsNotSaved')}
                            className="input input--code h-48"
                            value={text}
                        />
                    )}
                </>
            )}

            {/* A role given after the page opened. */}
            {canConfigure && !open.isFetchedAfterMount && <p>{t('config.loadingDraft')}</p>}

            {/* Only when the editor shows no draft and the server said there is none: one it could not read
                may well exist, and one that went away is first replaced with "Load the latest". */}
            {canConfigure && !base && fetched === null && !open.isError && published.data !== undefined && (
                <UiButton
                    id={CHECKLIST_CONTROLS.opener}
                    variant={behind ? 'default' : 'main'}
                    // A first draft names the project as it is: wait until it is known.
                    disabled={held || (published.data === null && !(meta.data && found))}
                    onClick={() =>
                        run(async () => {
                            // The button waits for both before a first publish.
                            const document = startingDocument(
                                published.data,
                                meta.data?.configSchemaVersion as number,
                                found as NonNullable<typeof found>
                            )

                            await adopt(
                                await stored(
                                    client.saveDraft(project, document, {
                                        baseRevisionId: published.data?.revisionId ?? null
                                    }),
                                    { notice: said('settings:config.startedNotice') }
                                )
                            )
                        })
                    }
                >
                    {published.data ? t('config.editInDraft') : t('config.startDraft')}
                </UiButton>
            )}
            {canConfigure && !base && fetched === null && published.data === null && (
                <p className="text-sm">{t('config.firstDraft')}</p>
            )}
            {canConfigure && fetched === null && published.data === null && projects.data && !found && (
                <p className="text-sm">
                    <Trans
                        i18nKey="config.notListed"
                        ns="settings"
                        components={{
                            link: (
                                <Link to="/projects" className="underline">
                                    {t('import.projectsLink')}
                                </Link>
                            )
                        }}
                    />
                </p>
            )}

            {newer && (
                <p role="status" className="text-sm">
                    {fetched === null
                        ? t('config.newerPublished')
                        : !base
                          ? t('config.newerOpened')
                          : fetched?.draft.status === 'pending_approval' &&
                              draft?.status === 'pending_approval'
                            ? t('config.newerChanged')
                            : draft?.status === 'pending_approval'
                              ? t('config.newerSentBack')
                              : fetched?.draft.status === 'pending_approval'
                                ? t('config.newerSentForApproval')
                                : t('config.newerSaved')}
                    {dirty && t('config.keptBeside')}
                </p>
            )}

            {canConfigure && base && draft?.status === 'draft' && (
                <DraftForm
                    controls={CHECKLIST_CONTROLS}
                    draft={draft}
                    text={text}
                    onText={(value) => {
                        setText(value)
                        setDirty(true)
                    }}
                    dirty={dirty}
                    busy={held}
                    behind={behind}
                    asksPasskey={asksPasskey}
                    check={shown}
                    acknowledged={acknowledged}
                    onAcknowledged={setAcknowledged}
                    confirmed={confirmed}
                    onConfirmed={setConfirmed}
                    onSave={() =>
                        run(async () => {
                            await adopt(
                                await stored(client.saveDraft(project, parsed(), { etag: base.etag }), {
                                    notice: said('settings:config.saved')
                                })
                            )
                            setNotice(said('settings:config.saved'))
                        })
                    }
                    onCheck={() =>
                        run(async () => {
                            const forKey = key

                            setCheckFor({ key: forKey, result: await client.checkConfig(project, parsed()) })
                        })
                    }
                    onPublish={(said) =>
                        run(async () => {
                            const outcome = await client.publishConfig(
                                project,
                                base.etag,
                                said.acknowledge,
                                said.values
                            )

                            if (outcome.status === 'published') {
                                await published_(draft.document, outcome.number)
                            } else {
                                await reload({
                                    notice: {
                                        parts: [
                                            { key: 'settings:config.sentForApproval' },
                                            { text: outcome.detail, words: outcome.words }
                                        ]
                                    }
                                })
                            }
                        })
                    }
                    onDiscard={() => {
                        // Asked before the step starts: cancelling leaves the page, and what it said, as it was.
                        if (!window.confirm(t('config.discardConfirm'))) {
                            return
                        }

                        void run(async () => {
                            await client.discardDraft(project, base.etag)
                            // Its saved text stays to copy into the next draft (after a refused publish, say);
                            // edits not saved go with the rest of what was set aside.
                            setDiscarded((kept) => [...kept, pretty(base.draft.document)])

                            if (dirty) {
                                setMine((kept) => [...kept, text])
                            }

                            await adopt(null)
                            setNotice(said('settings:config.discardedNotice'))
                        })
                    }}
                />
            )}

            {canConfigure && base && draft?.status === 'pending_approval' && (
                <Pending
                    controls={CHECKLIST_CONTROLS}
                    project={project}
                    client={client}
                    loaded={base}
                    refused={shown}
                    me={me}
                    canPublish={canPublish}
                    busy={held}
                    behind={behind}
                    asksPasskey={asksPasskey}
                    acknowledged={acknowledged}
                    onAcknowledged={setAcknowledged}
                    confirmed={confirmed}
                    onConfirmed={setConfirmed}
                    reason={reason}
                    onReason={setReason}
                    onReload={() => run(loadLatest)}
                    onApprove={(said) =>
                        run(async () => {
                            const outcome = await client.approveRevision(
                                project,
                                draft.id,
                                base.etag,
                                said.acknowledge,
                                said.values
                            )

                            if (outcome.status === 'published') {
                                await published_(draft.document, outcome.number)
                            } else {
                                // It still waits, on someone else: show it as the server has it now.
                                await reload({ notice: { text: outcome.detail, words: outcome.words } })
                            }
                        })
                    }
                    onReject={(withdraw) =>
                        run(async () => {
                            await client.rejectRevision(
                                project,
                                draft.id,
                                base.etag,
                                withdraw ? undefined : reason
                            )
                            await reload(
                                withdraw
                                    ? { notice: said('settings:config.withdrawnNotice') }
                                    : { notice: said('settings:config.sentBackNotice') }
                            )
                        })
                    }
                />
            )}

            {notice && (
                <p role="status" className="text-sm">
                    {noticeText(notice)}
                </p>
            )}
            {ofImport && (
                <div id={CHECKLIST_CONTROLS.problems} className="space-y-2">
                    <Issues title={t('config.toFixBeforePublishing')} issues={ofImport.errors} />
                    <Issues title={t('config.warnings')} tone="care" issues={ofImport.warnings} />
                </div>
            )}
            <Issues title={t('config.errors')} issues={refusedTargets(error)} />
            <ConfigErrorNote
                error={error}
                confirm={
                    !offersConfirmation
                        ? undefined
                        : {
                              userId: me.user.id,
                              begin: () => {
                                  const refused = lastStep.current?.step
                                  setConfirming(true)

                                  return (confirmed) => {
                                      setConfirming(false)
                                      if (confirmed && refused) void run(refused)
                                  }
                              }
                          }
                }
            />
            {gone && (
                <p className="text-sm">
                    <Trans
                        i18nKey="config.renamed"
                        ns="settings"
                        components={{
                            link: (
                                <Link to="/projects" className="underline">
                                    {t('import.projectsLink')}
                                </Link>
                            )
                        }}
                    />
                </p>
            )}
            {behind && (
                <UiButton variant="main" onClick={() => run(loadLatest)} disabled={held}>
                    {t('config.loadLatest')}
                </UiButton>
            )}
            {discarded.map((each, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: kept in the order they were discarded
                <section key={index} className="sections">
                    <h3 className="h">{t('config.discardedDraft')}</h3>
                    <textarea
                        readOnly
                        aria-label={t('config.discardedDraft')}
                        className="input input--code h-48"
                        value={each}
                    />
                    <UiButton
                        // A publish on its way carries these to a renamed project's page as they were.
                        disabled={held}
                        onClick={() => setDiscarded((kept) => kept.filter((_, at) => at !== index))}
                    >
                        {t('config.dismiss')}
                    </UiButton>
                </section>
            ))}
            {mine.map((edits, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: kept in the order they were set aside
                <section key={index} className="sections">
                    <h3 className="h">{t('config.editsNotSaved')}</h3>
                    <p className="text-sm">{t('config.copyBack')}</p>
                    <textarea
                        readOnly
                        aria-label={t('config.editsNotSaved')}
                        className="input input--code h-48"
                        value={edits}
                    />
                    <UiButton
                        // A publish on its way carries these to a renamed project's page as they were.
                        disabled={held}
                        onClick={() => setMine((kept) => kept.filter((_, at) => at !== index))}
                    >
                        {t('config.dismiss')}
                    </UiButton>
                </section>
            ))}
        </>
    )
}

/** A value of the project's own that would newly be used (CFG-719): it has a list and a tick of its own. */
const isValue = (issue: ConfigIssue) => issue.code === 'CFG-719'

/** What of the findings shown was said to be read, as publishing and approving take it. */
function consent(
    check: ConfigCheck | null | undefined,
    acknowledged: boolean,
    confirmed: string | undefined
) {
    const values = confirmed === check?.confirmProductionValues ? confirmed : undefined

    return { acknowledge: acknowledged, values }
}

type Consent = ReturnType<typeof consent>

function ValuesToConfirm({
    check,
    confirmed,
    onConfirmed
}: {
    check: ConfigCheck | null | undefined
    confirmed: string | undefined
    onConfirmed: (code: string | undefined) => void
}) {
    const { t } = useTranslation('settings')
    const values = check?.warnings.filter(isValue) ?? []
    const code = check?.confirmProductionValues

    if (values.length === 0) return null

    return (
        <div className="space-y-2">
            <Issues title={t('config.valuesTitle')} tone="care" issues={values} />
            {/* No code comes with errors: there is nothing to confirm until they are fixed. */}
            {code !== undefined && (
                <label className="check">
                    <input
                        type="checkbox"
                        checked={confirmed === code}
                        onChange={(event) => onConfirmed(event.target.checked ? code : undefined)}
                    />
                    {t('config.confirmValues')}
                </label>
            )}
        </div>
    )
}

function DraftForm(props: {
    controls: SetupControls
    draft: Draft
    text: string
    onText: (text: string) => void
    dirty: boolean
    busy: boolean
    /** The server holds something newer than what is shown. */
    behind: boolean
    /** A publish waits for a passkey. */
    asksPasskey: boolean
    check: ConfigCheck | null
    acknowledged: boolean
    onAcknowledged: (value: boolean) => void
    confirmed: string | undefined
    onConfirmed: (code: string | undefined) => void
    onSave: () => void
    onCheck: () => void
    onPublish: (said: Consent) => void
    onDiscard: () => void
}) {
    const { t } = useTranslation('settings')
    const { draft, check, busy, dirty, behind } = props
    const failing = check !== null && (!check.valid || check.errors.length > 0)
    const warnings = check?.warnings.filter((issue) => !isValue(issue)) ?? []

    return (
        <section className="sections draft" data-help="revision.publish">
            <div className="helphead">
                <h2 className="h">{t('config.draftHeading')}</h2>
                <HelpButton topic="revision.publish" name={t('config.draftHeading')} />
            </div>
            {draft.rejection && (
                <Note
                    tone="care"
                    title={t('config.sentBackTitle', {
                        when: when(draft.rejection.at),
                        reason: draft.rejection.reason
                    })}
                />
            )}
            <textarea
                id={props.controls.editor}
                aria-label={t('config.document')}
                className="input input--code h-96"
                value={props.text}
                onChange={(event) => props.onText(event.target.value)}
                // Not while a save is on its way: an edit made then would be written over the saved text.
                disabled={busy}
                spellCheck={false}
            />
            <div className="actions">
                {/* One button in ink: what there is to do next. */}
                <UiButton
                    variant={dirty && !behind ? 'main' : 'default'}
                    onClick={props.onSave}
                    disabled={busy || !dirty}
                >
                    {t('config.save')}
                </UiButton>
                <UiButton id={props.controls.check} onClick={props.onCheck} disabled={busy}>
                    {t('config.check')}
                </UiButton>
                <UiButton
                    id={props.controls.publish}
                    variant={dirty || behind || failing || props.asksPasskey ? 'default' : 'main'}
                    onClick={() => props.onPublish(consent(check, props.acknowledged, props.confirmed))}
                    disabled={busy || dirty}
                >
                    {t('config.publish')}
                </UiButton>
                <UiButton variant="danger" onClick={props.onDiscard} disabled={busy}>
                    {t('config.discard')}
                </UiButton>
            </div>
            {dirty && <p className="help">{t('config.saveFirst')}</p>}
            {check && (
                <>
                    {check.valid && check.errors.length === 0 && (
                        <p role="status">
                            {t('config.noErrors')}
                            {check.requiresApproval && t('config.protectedApproval')}
                        </p>
                    )}
                    {(check.errors.length > 0 || check.warnings.length > 0) && (
                        <div id={props.controls.problems} className="space-y-2">
                            <ValuesToConfirm
                                check={check}
                                confirmed={props.confirmed}
                                onConfirmed={props.onConfirmed}
                            />
                            <Issues title={t('config.errors')} issues={check.errors} />
                            <Issues title={t('config.warnings')} tone="care" issues={warnings} />
                        </div>
                    )}
                    {warnings.length > 0 && (
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={props.acknowledged}
                                onChange={(event) => props.onAcknowledged(event.target.checked)}
                            />
                            {t('config.readWarningsPublish')}
                        </label>
                    )}
                </>
            )}
        </section>
    )
}

function Pending(props: {
    controls: SetupControls
    project: string
    /** The API for the organization the page is for. */
    client: ReturnType<typeof apiFor>
    loaded: Loaded
    /** What the server said when it refused an approval, which may be newer than the check below. */
    refused: ConfigCheck | null
    me: Me
    canPublish: boolean
    busy: boolean
    behind: boolean
    asksPasskey: boolean
    acknowledged: boolean
    onAcknowledged: (value: boolean) => void
    confirmed: string | undefined
    onConfirmed: (code: string | undefined) => void
    reason: string
    onReason: (reason: string) => void
    onReload: () => void
    onApprove: (said: Consent) => void
    onReject: (withdraw: boolean) => void
}) {
    const { t } = useTranslation('settings')
    const { loaded, me, busy, behind } = props
    const { draft } = loaded
    const waiting = printable(draft.document, t('config.targetNotShown'))
    const wrote = draft.editors.includes(me.user.id)
    // What the approver is asked to read: the findings for this very version.
    const check = useQuery({
        queryKey: ['check', props.project, loaded.etag],
        queryFn: () => props.client.checkStoredDraft(props.project, loaded.etag),
        enabled: !wrote && props.canPublish,
        // Each try is a check that the server counts, and the minute it says to wait outlasts them all.
        retry: (failures, error) =>
            !(error instanceof ApiError && error.code === 'rate_limited') &&
            retryUnlessRefused(failures, error)
    })
    const summary = draft.changeSummary
    const findings = props.refused ?? check.data
    const warnings = findings?.warnings.filter((issue) => !isValue(issue)) ?? []
    const errors = findings?.errors ?? []
    const values = findings?.warnings.filter(isValue) ?? []
    const said = consent(findings, props.acknowledged, props.confirmed)

    return (
        <section className="sections draft" data-help="revision.approval">
            <div className="helphead">
                <h2 className="h">{t('config.waitingHeading')}</h2>
                <HelpButton topic="revision.approval" name={t('config.waitingHeading')} />
            </div>
            <p>
                {summary?.touchesProtected ? t('config.protectedApproves') : t('config.someoneApproves')}
                {summary &&
                    t('config.changeSummary', {
                        added: summary.added,
                        removed: summary.removed,
                        changed: summary.changed
                    })}
                {t('config.fullStop')}
            </p>
            {waiting.left && <p className="help">{t('config.targetsLeftOut')}</p>}
            <div className="split split--side">
                <section
                    className="code max-h-96"
                    aria-label={t('config.documentWaiting')}
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it
                    tabIndex={0}
                >
                    <pre>{pretty(waiting.shown)}</pre>
                </section>
                <div>
                    {wrote ? (
                        <UiButton onClick={() => props.onReject(true)} disabled={busy}>
                            {t('config.withdraw')}
                        </UiButton>
                    ) : props.canPublish ? (
                        <>
                            {check.isPending && <p className="help">{t('config.checking')}</p>}
                            <ErrorNote error={saidOfDraft(check.error)} />
                            {check.isError &&
                                (check.error instanceof ApiError && STALE.includes(check.error.code) ? (
                                    <UiButton
                                        variant={behind ? 'default' : 'main'}
                                        onClick={props.onReload}
                                        disabled={busy}
                                    >
                                        {t('config.loadForReview')}
                                    </UiButton>
                                ) : (
                                    <UiButton
                                        onClick={() => void check.refetch()}
                                        disabled={busy || check.isFetching}
                                    >
                                        {t('config.retryCheck')}
                                    </UiButton>
                                ))}
                            {(errors.length > 0 || warnings.length > 0 || values.length > 0) && (
                                <div id={props.controls.problems} className="space-y-2">
                                    <ValuesToConfirm
                                        check={findings}
                                        confirmed={props.confirmed}
                                        onConfirmed={props.onConfirmed}
                                    />
                                    <Issues title={t('config.errors')} issues={errors} />
                                    <Issues title={t('config.warnings')} tone="care" issues={warnings} />
                                </div>
                            )}
                            {warnings.length > 0 && (
                                <label className="check">
                                    <input
                                        type="checkbox"
                                        checked={props.acknowledged}
                                        onChange={(event) => props.onAcknowledged(event.target.checked)}
                                    />
                                    {t('config.readWarnings')}
                                </label>
                            )}
                            <UiButton
                                id={props.controls.publish}
                                variant={
                                    behind || check.isError || errors.length > 0 || props.asksPasskey
                                        ? 'default'
                                        : 'main'
                                }
                                onClick={() => props.onApprove(said)}
                                disabled={
                                    busy ||
                                    check.isFetching ||
                                    check.isError ||
                                    !findings ||
                                    errors.length > 0 ||
                                    (warnings.length > 0 && !props.acknowledged) ||
                                    (values.length > 0 && said.values === undefined)
                                }
                            >
                                {t('config.approvePublish')}
                            </UiButton>
                            <label className="control">
                                <span className="label">{t('config.whatToChange')}</span>
                                <textarea
                                    className="input"
                                    rows={3}
                                    value={props.reason}
                                    // The server keeps up to 2,000 characters of it.
                                    maxLength={REASON_LIMIT}
                                    onChange={(event) => props.onReason(event.target.value)}
                                />
                                <span className="help">
                                    {t('config.characters', {
                                        length: props.reason.length,
                                        limit: REASON_LIMIT.toLocaleString(
                                            currentLocale() === 'th' ? 'th' : 'en'
                                        )
                                    })}
                                </span>
                            </label>
                            <UiButton
                                onClick={() => props.onReject(false)}
                                disabled={busy || props.reason.trim() === ''}
                            >
                                {t('config.sendBack')}
                            </UiButton>
                        </>
                    ) : (
                        <p className="help">{t('config.approverOnly')}</p>
                    )}
                </div>
            </div>
        </section>
    )
}
