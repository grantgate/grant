// SPDX-License-Identifier: Apache-2.0
// A project's configuration (09 §13.3, 03 §19): what is published, and the one shared draft written as a
// JSON document, checked, published, or sent for approval when it touches a protected environment
// (12 §17). The builder screens of 04 replace the JSON editor later; this page is how a project gets its
// first published configuration until then.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useNavigate, useParams } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import {
    ApiError,
    api,
    type ConfigCheck,
    type ConfigIssue,
    type Draft,
    type Me,
    type Project
} from '../api.ts'
import { OrgGate } from '../org-gate.tsx'
import { Button, ErrorNote } from '../ui.tsx'

/** Where a project with nothing published starts: releases announced from CI, and one environment. */
export function starterDocument(schemaVersion: number, project: Pick<Project, 'slug' | 'name'>) {
    return {
        schemaVersion,
        project: { slug: project.slug, name: project.name },
        environments: [{ id: 'production', name: 'Production' }],
        releaseTypes: [
            {
                id: 'release',
                name: 'Release',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ]
    }
}

type Loaded = { draft: Draft; etag: string }

declare module '@tanstack/react-router' {
    interface HistoryState {
        /** What the page just did, carried to the project's new URL after a rename. */
        notice?: string
    }
}

/**
 * Two loads of the open revision show the same thing: the same version in the same state. Submitting one
 * for approval keeps its version, so the ETag alone would miss it.
 */
const sameLoad = (a: Loaded | null | undefined, b: Loaded | null | undefined) =>
    (a ?? null) === (b ?? null) || (a?.etag === b?.etag && a?.draft.status === b?.draft.status)

const pretty = (document: unknown) => JSON.stringify(document, null, 2)
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '')
/** The slug a document gives its project when published (03 §5). */
const slugOf = (document: unknown) =>
    (document as { project?: { slug?: unknown } } | null)?.project?.slug as string | undefined

/** Answers that mean the page shows an older state than the server's: loading the latest helps. */
const STALE = ['config.draft_conflict', 'config.pending_approval', 'config.no_draft', 'not_found']

/** A project that is not there any more (renamed, say): loading it again cannot help. */
const projectGone = (error: unknown) =>
    error instanceof ApiError && error.code === 'not_found' && error.body.title === 'Project not found'

export function ProjectConfig() {
    const { project } = useParams({ from: '/projects/$project' })

    return (
        <OrgGate title={`Project ${project}`} wide>
            {(me) => <ConfigEditor key={project} project={project} me={me} />}
        </OrgGate>
    )
}

function Issues({ title, issues }: { title: string; issues: ConfigIssue[] }) {
    if (issues.length === 0) {
        return null
    }

    return (
        <section>
            <h3 className="font-semibold">{title}</h3>
            <ul className="list-disc pl-6 text-sm">
                {issues.map((issue, index) => (
                    // Two findings can read the same; their place in the list tells them apart.
                    // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole, never reordered
                    <li key={index}>
                        <code>{issue.path || '(document)'}</code> {issue.message} <span>({issue.code})</span>
                    </li>
                ))}
            </ul>
        </section>
    )
}

function ConfigEditor({ project, me }: { project: string; me: Me }) {
    const queryClient = useQueryClient()
    const navigate = useNavigate()
    const canConfigure = me.permissions.includes('project.configure')
    const canPublish = me.permissions.includes('project.publish')
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects })
    const published = useQuery({ queryKey: ['config', project], queryFn: () => api.config(project) })
    const open = useQuery({
        queryKey: ['draft', project],
        queryFn: () => api.draft(project),
        enabled: canConfigure
    })
    // The version the editor's text was loaded from. Every action sends its ETag, never that of a newer
    // version fetched in the background, so the server refuses what this person has not seen.
    const [base, setBase] = useState<Loaded | null>(null)
    const [text, setText] = useState('')
    const [dirty, setDirty] = useState(false)
    // Edits set aside when the latest version was loaded over them, to copy back.
    const [mine, setMine] = useState<string | null>(null)
    const [check, setCheck] = useState<ConfigCheck | null>(null)
    const [acknowledged, setAcknowledged] = useState(false)
    const [reason, setReason] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [notice, setNotice] = useState<string | null>(null)
    const fetched = canConfigure ? open.data : undefined
    const location = useLocation()
    // Ids compare without case, as the server's do.
    const found = projects.data?.find((each) => each.slug === project || each.id === project.toLowerCase())

    // A notice the page carried here from the project's old URL.
    useEffect(() => {
        if (location.state.notice) {
            setNotice(location.state.notice)
        }
    }, [location.state.notice])

    /** Shows `next` in the editor, forgetting edits, findings and acknowledgements made for the old text. */
    const adopt = async (next: Loaded | null) => {
        // A fetch started before this answer would land after it and bring the older version back.
        await queryClient.cancelQueries({ queryKey: ['draft', project] })
        queryClient.setQueryData(['draft', project], next)
        setBase(next)
        setText(next ? pretty(next.draft.document) : '')
        setDirty(false)
        setCheck(null)
        setAcknowledged(false)
    }

    // A version fetched in the background replaces the editor only while it holds no edits.
    useEffect(() => {
        if (fetched === undefined || dirty || sameLoad(fetched, base)) {
            return
        }

        setBase(fetched)
        setText(fetched ? pretty(fetched.draft.document) : '')
        setCheck(null)
        setAcknowledged(false)
    }, [fetched, base, dirty])

    async function run(step: () => Promise<void>) {
        setBusy(true)
        setError(null)
        setNotice(null)

        try {
            await step()
        } catch (caught) {
            // The API's own advice (PUT …/config/draft) means nothing here: say what happened.
            setError(
                caught instanceof ApiError && caught.code === 'config.no_draft'
                    ? new ApiError(
                          404,
                          caught.code,
                          'The draft was published or discarded by someone else meanwhile.',
                          'Load the latest configuration to see what is published now.'
                      )
                    : caught
            )

            // A refused publish says why: the findings are in the answer.
            if (caught instanceof ApiError && Array.isArray(caught.body.warnings)) {
                setCheck({
                    valid: !Array.isArray(caught.body.errors) || caught.body.errors.length === 0,
                    errors: (caught.body.errors as ConfigIssue[] | undefined) ?? [],
                    warnings: caught.body.warnings as ConfigIssue[]
                })
            }
        } finally {
            setBusy(false)
        }
    }

    /** The server's latest, over the editor; edits not saved are kept aside to copy back. */
    const loadLatest = async () => {
        if (dirty) {
            setMine(text)
        }

        await adopt(await api.draft(project))
        await queryClient.invalidateQueries({ queryKey: ['config', project] })
    }

    /** After a publish: the draft is gone, and the document may have renamed the project. */
    const published_ = async (document: unknown, number: number) => {
        const slug = slugOf(document)

        const done = `Published as revision ${number}.`

        await adopt(null)
        setNotice(done)
        await queryClient.invalidateQueries({ queryKey: ['projects'] })

        // A URL with the project's id keeps working; one with its old slug does not.
        if (slug && slug !== project && project.toLowerCase() !== found?.id) {
            await navigate({ to: '/projects/$project', params: { project: slug }, state: { notice: done } })
            return
        }

        await queryClient.invalidateQueries({ queryKey: ['config', project] })
    }

    /** The editor's text as a document, or an error that says what to fix. */
    const parsed = () => {
        let document: unknown

        try {
            document = JSON.parse(text)
        } catch (caught) {
            throw new ApiError(0, 'json', `The document is not JSON: ${(caught as Error).message}`)
        }

        if (document === null || typeof document !== 'object' || Array.isArray(document)) {
            throw new ApiError(
                0,
                'json',
                'The document must be a JSON object: { "schemaVersion": …, "project": … }.'
            )
        }

        return document
    }

    if (published.isPending || (canConfigure && open.isPending)) {
        return <p>Loading…</p>
    }

    const draft = base?.draft
    const code = error instanceof ApiError ? error.code : undefined
    // An approver told the project was published meanwhile sends the revision back instead (the hint).
    const stale =
        !projectGone(error) &&
        ((code && STALE.includes(code)) ||
            (code === 'config.rebase_required' && draft?.status !== 'pending_approval'))
    const newer = dirty && fetched !== undefined && !sameLoad(fetched, base)

    return (
        <>
            <p>
                <Link to="/projects" className="underline">
                    Projects
                </Link>
            </p>
            <ErrorNote error={published.error ?? open.error} />
            <ErrorNote error={meta.error ?? projects.error} />
            {published.data && (
                <p>
                    Published revision {published.data.number}, {when(published.data.publishedAt)}.
                </p>
            )}
            {published.data === null && (
                <p>Nothing is published yet: announced releases are refused until a configuration is.</p>
            )}

            {!canConfigure && (
                <>
                    <p className="text-sm">
                        Your role in this organization can read the configuration, not change it.
                    </p>
                    {published.data && (
                        <pre className="overflow-auto rounded-md border p-3 text-sm">
                            {pretty(published.data.document)}
                        </pre>
                    )}
                </>
            )}

            {canConfigure && !draft && published.data !== undefined && (
                <Button
                    // A first draft names the project as it is: wait until it is known.
                    disabled={busy || (published.data === null && !(meta.data && found))}
                    onClick={() =>
                        run(async () => {
                            const document =
                                published.data?.document ??
                                starterDocument(
                                    (meta.data as { configSchemaVersion: number }).configSchemaVersion,
                                    found as Project
                                )

                            await adopt(
                                await api.saveDraft(project, document, {
                                    baseRevisionId: published.data?.revisionId ?? null
                                })
                            )
                        })
                    }
                >
                    {published.data ? 'Edit in a draft' : 'Start a draft'}
                </Button>
            )}
            {canConfigure && !draft && published.data === null && projects.data && !found && (
                <p className="text-sm">
                    This project is not in the organization's list, so a first draft cannot be named after it.
                    Open it from{' '}
                    <Link to="/projects" className="underline">
                        Projects
                    </Link>
                    .
                </p>
            )}

            {newer && (
                <p role="status" className="text-sm">
                    {fetched === null
                        ? 'The draft was published or discarded meanwhile. Load the latest to start from what is published; your edits are kept beside it to copy.'
                        : fetched?.draft.status === 'pending_approval'
                          ? 'The draft was sent for approval meanwhile, so it cannot be saved. Load the latest; your edits are kept beside it to copy.'
                          : 'Someone saved a newer version of the draft. Saving yours will be refused: load the latest, and your edits are kept beside it to copy.'}
                </p>
            )}

            {canConfigure && base && draft?.status === 'draft' && (
                <DraftForm
                    draft={draft}
                    text={text}
                    onText={(value) => {
                        setText(value)
                        setDirty(true)
                        setCheck(null)
                        setAcknowledged(false)
                    }}
                    dirty={dirty}
                    busy={busy}
                    check={check}
                    acknowledged={acknowledged}
                    onAcknowledged={setAcknowledged}
                    onSave={() =>
                        run(async () => {
                            await adopt(await api.saveDraft(project, parsed(), { etag: base.etag }))
                            setNotice('Saved.')
                        })
                    }
                    onCheck={() =>
                        run(async () => {
                            setAcknowledged(false)
                            setCheck(await api.checkConfig(project, parsed()))
                        })
                    }
                    onPublish={() =>
                        run(async () => {
                            const outcome = await api.publishConfig(project, base.etag, acknowledged)

                            if (outcome.status === 'published') {
                                await published_(draft.document, outcome.number)
                            } else {
                                await adopt(await api.draft(project))
                                setNotice(`Sent for approval. ${outcome.detail}`)
                            }
                        })
                    }
                    onDiscard={() =>
                        run(async () => {
                            if (window.confirm('Discard the draft, with everyone’s edits in it?')) {
                                await api.discardDraft(project, base.etag)
                                await adopt(null)
                                setNotice('Discarded.')
                            }
                        })
                    }
                />
            )}

            {canConfigure && base && draft?.status === 'pending_approval' && (
                <Pending
                    project={project}
                    loaded={base}
                    refused={check}
                    me={me}
                    canPublish={canPublish}
                    busy={busy}
                    acknowledged={acknowledged}
                    onAcknowledged={setAcknowledged}
                    reason={reason}
                    onReason={setReason}
                    onApprove={() =>
                        run(async () => {
                            const outcome = await api.approveRevision(
                                project,
                                draft.id,
                                base.etag,
                                acknowledged
                            )

                            if (outcome.status === 'published') {
                                await published_(draft.document, outcome.number)
                            } else {
                                // It still waits, on someone else: show it as the server has it now.
                                await adopt(await api.draft(project))
                                setNotice(outcome.detail)
                            }
                        })
                    }
                    onReject={(withdraw) =>
                        run(async () => {
                            await api.rejectRevision(
                                project,
                                draft.id,
                                base.etag,
                                withdraw ? undefined : reason
                            )
                            await adopt(await api.draft(project))
                            setReason('')
                            setNotice(
                                withdraw ? 'Withdrawn: it is a draft again.' : 'Sent back to its author.'
                            )
                        })
                    }
                />
            )}

            {notice && (
                <p role="status" className="text-sm">
                    {notice}
                </p>
            )}
            <ErrorNote error={error} />
            {projectGone(error) && (
                <p className="text-sm">
                    It may have been renamed by a publish. Open it from{' '}
                    <Link to="/projects" className="underline">
                        Projects
                    </Link>
                    .
                </p>
            )}
            {(stale || newer) && (
                <Button onClick={() => run(loadLatest)} disabled={busy}>
                    Load the latest configuration
                </Button>
            )}
            {mine !== null && (
                <section className="space-y-2">
                    <h3 className="font-semibold">Your edits, not saved</h3>
                    <p className="text-sm">Copy what you need into the draft above, then save.</p>
                    <textarea
                        readOnly
                        aria-label="Your edits, not saved"
                        className="h-48 w-full rounded-md border p-3 font-mono text-sm"
                        value={mine}
                    />
                </section>
            )}
        </>
    )
}

function DraftForm(props: {
    draft: Draft
    text: string
    onText: (text: string) => void
    dirty: boolean
    busy: boolean
    check: ConfigCheck | null
    acknowledged: boolean
    onAcknowledged: (value: boolean) => void
    onSave: () => void
    onCheck: () => void
    onPublish: () => void
    onDiscard: () => void
}) {
    const { draft, check, busy, dirty } = props

    return (
        <section className="space-y-3">
            <h2 className="text-xl font-semibold">Draft</h2>
            {draft.rejection && (
                <div role="note" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
                    Sent back {when(draft.rejection.at)}: {draft.rejection.reason}
                </div>
            )}
            <textarea
                aria-label="Configuration document"
                className="h-96 w-full rounded-md border p-3 font-mono text-sm"
                value={props.text}
                onChange={(event) => props.onText(event.target.value)}
                // Not while a save is on its way: an edit made then would be written over the saved text.
                disabled={busy}
                spellCheck={false}
            />
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Button onClick={props.onSave} disabled={busy || !dirty}>
                    Save
                </Button>
                <Button onClick={props.onCheck} disabled={busy}>
                    Check
                </Button>
                <Button onClick={props.onPublish} disabled={busy || dirty}>
                    Publish
                </Button>
                <Button onClick={props.onDiscard} disabled={busy}>
                    Discard
                </Button>
            </div>
            {dirty && <p className="text-sm">Save the draft before publishing it.</p>}
            {check && (
                <>
                    {check.valid && check.errors.length === 0 && (
                        <p role="status">
                            No errors.
                            {check.requiresApproval &&
                                ' It touches a protected environment, so publishing it waits for someone else to approve.'}
                        </p>
                    )}
                    <Issues title="Errors" issues={check.errors} />
                    <Issues title="Warnings" issues={check.warnings} />
                    {check.warnings.length > 0 && (
                        <label className="flex items-center gap-2 text-sm">
                            <input
                                type="checkbox"
                                checked={props.acknowledged}
                                onChange={(event) => props.onAcknowledged(event.target.checked)}
                            />
                            I have read the warnings; publish anyway.
                        </label>
                    )}
                </>
            )}
        </section>
    )
}

function Pending(props: {
    project: string
    loaded: Loaded
    /** What the server said when it refused an approval, which may be newer than the check below. */
    refused: ConfigCheck | null
    me: Me
    canPublish: boolean
    busy: boolean
    acknowledged: boolean
    onAcknowledged: (value: boolean) => void
    reason: string
    onReason: (reason: string) => void
    onApprove: () => void
    onReject: (withdraw: boolean) => void
}) {
    const { loaded, me, busy } = props
    const { draft } = loaded
    const wrote = draft.editors.includes(me.user.id)
    // What the approver is asked to read: the findings for this very version.
    const check = useQuery({
        queryKey: ['check', props.project, loaded.etag],
        queryFn: () => api.checkConfig(props.project, draft.document),
        enabled: !wrote && props.canPublish
    })
    const summary = draft.changeSummary
    const findings = props.refused ?? check.data
    const warnings = findings?.warnings ?? []
    const errors = findings?.errors ?? []

    return (
        <section className="space-y-3">
            <h2 className="text-xl font-semibold">Waiting for approval</h2>
            <p>
                {summary?.touchesProtected
                    ? 'It touches a protected environment, so someone who can publish and did not write it approves it'
                    : 'Someone who can publish approves it'}
                {summary &&
                    ` (${summary.added} added, ${summary.removed} removed, ${summary.changed} changed)`}
                .
            </p>
            <pre className="max-h-96 overflow-auto rounded-md border p-3 text-sm">
                {pretty(draft.document)}
            </pre>
            {wrote ? (
                <Button onClick={() => props.onReject(true)} disabled={busy}>
                    Withdraw to edit it
                </Button>
            ) : props.canPublish ? (
                <>
                    {check.isPending && <p className="text-sm">Checking it…</p>}
                    <ErrorNote error={check.error} />
                    <Issues title="Errors" issues={errors} />
                    <Issues title="Warnings" issues={warnings} />
                    {warnings.length > 0 && (
                        <label className="flex items-center gap-2 text-sm">
                            <input
                                type="checkbox"
                                checked={props.acknowledged}
                                onChange={(event) => props.onAcknowledged(event.target.checked)}
                            />
                            I have read its warnings.
                        </label>
                    )}
                    <Button
                        onClick={props.onApprove}
                        disabled={
                            busy ||
                            !findings ||
                            errors.length > 0 ||
                            (warnings.length > 0 && !props.acknowledged)
                        }
                    >
                        Approve and publish
                    </Button>
                    <label className="block">
                        <span className="text-sm font-medium">What to change</span>
                        <textarea
                            className="mt-1 w-full rounded-md border px-3 py-2"
                            value={props.reason}
                            onChange={(event) => props.onReason(event.target.value)}
                        />
                    </label>
                    <Button
                        onClick={() => props.onReject(false)}
                        disabled={busy || props.reason.trim() === ''}
                    >
                        Send back
                    </Button>
                </>
            ) : (
                <p className="text-sm">Someone who can publish approves or sends it back.</p>
            )}
        </section>
    )
}
