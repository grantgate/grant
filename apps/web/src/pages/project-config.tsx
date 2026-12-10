// SPDX-License-Identifier: Apache-2.0
// A project's configuration (09 §13.3, 03 §19): what is published, and the one shared draft written as a
// JSON document, checked, published, or sent for approval when it touches a protected environment
// (12 §17). The builder screens of 04 replace the JSON editor later; this page is how a project gets its
// first published configuration until then.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { ApiError, api, type ConfigCheck, type ConfigIssue, type Draft, type Me } from '../api.ts'
import { OrgGate } from '../org-gate.tsx'
import { Button, ErrorNote } from '../ui.tsx'

/** Where a project with nothing published starts: releases announced from CI, and one environment. */
export function starterDocument(schemaVersion: number, project: { slug: string; name: string }) {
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

const pretty = (document: unknown) => JSON.stringify(document, null, 2)
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '')

export function ProjectConfig() {
    const { project } = useParams({ from: '/projects/$project' })

    return (
        <OrgGate title={`Project ${project}`} wide>
            {(me) => <ConfigEditor project={project} me={me} />}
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
                {issues.map((issue) => (
                    <li key={`${issue.code} ${issue.path} ${issue.message}`}>
                        <code>{issue.path || '(document)'}</code> {issue.message} <span>({issue.code})</span>
                    </li>
                ))}
            </ul>
        </section>
    )
}

function ConfigEditor({ project, me }: { project: string; me: Me }) {
    const queryClient = useQueryClient()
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
    const [text, setText] = useState('')
    const [dirty, setDirty] = useState(false)
    const [check, setCheck] = useState<ConfigCheck | null>(null)
    const [acknowledged, setAcknowledged] = useState(false)
    const [reason, setReason] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [notice, setNotice] = useState<string | null>(null)
    const draft = open.data?.draft
    const etag = open.data?.etag

    // A draft read from the server replaces the editor, unless there are edits not saved yet.
    useEffect(() => {
        if (draft && !dirty) {
            setText(pretty(draft.document))
        }
    }, [draft, dirty])

    async function run(step: () => Promise<void>) {
        setBusy(true)
        setError(null)
        setNotice(null)

        try {
            await step()
        } catch (caught) {
            setError(caught)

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

    const reload = async () => {
        setDirty(false)
        setCheck(null)
        await queryClient.invalidateQueries({ queryKey: ['draft', project] })
        await queryClient.invalidateQueries({ queryKey: ['config', project] })
    }

    /** The editor's text as a document, or an error that says where it stops being JSON. */
    const parsed = () => {
        try {
            return JSON.parse(text) as unknown
        } catch (caught) {
            throw new ApiError(0, 'json', `The document is not JSON: ${(caught as Error).message}`)
        }
    }

    if (published.isPending || (canConfigure && open.isPending)) {
        return <p>Loading…</p>
    }

    const conflict =
        error instanceof ApiError && ['config.draft_conflict', 'config.rebase_required'].includes(error.code)

    return (
        <>
            <p>
                <Link to="/projects" className="underline">
                    Projects
                </Link>
            </p>
            <ErrorNote error={published.error ?? open.error} />
            {published.data ? (
                <p>
                    Published revision {published.data.number}, {when(published.data.publishedAt)}.
                </p>
            ) : (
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

            {canConfigure && !draft && (
                <Button
                    disabled={busy || meta.isPending}
                    onClick={() =>
                        run(async () => {
                            const name = projects.data?.find(
                                (each) => each.slug === project || each.id === project
                            )?.name
                            const document =
                                published.data?.document ??
                                starterDocument(meta.data?.configSchemaVersion ?? 1, {
                                    slug: project,
                                    name: name ?? project
                                })

                            await api.saveDraft(project, document, {
                                baseRevisionId: published.data?.revisionId ?? null
                            })
                            await reload()
                        })
                    }
                >
                    {published.data ? 'Edit in a draft' : 'Start a draft'}
                </Button>
            )}

            {canConfigure && draft?.status === 'draft' && (
                <DraftForm
                    draft={draft}
                    text={text}
                    onText={(value) => {
                        setText(value)
                        setDirty(true)
                        setCheck(null)
                    }}
                    dirty={dirty}
                    busy={busy}
                    check={check}
                    acknowledged={acknowledged}
                    onAcknowledged={setAcknowledged}
                    onSave={() =>
                        run(async () => {
                            await api.saveDraft(project, parsed(), { etag: etag as string })
                            await reload()
                            setNotice('Saved.')
                        })
                    }
                    onCheck={() => run(async () => setCheck(await api.checkConfig(project, parsed())))}
                    onPublish={() =>
                        run(async () => {
                            const outcome = await api.publishConfig(project, etag as string, acknowledged)

                            await reload()
                            setAcknowledged(false)
                            setNotice(
                                outcome.status === 'published'
                                    ? `Published as revision ${outcome.number}.`
                                    : `Sent for approval. ${outcome.detail}`
                            )
                        })
                    }
                    onDiscard={() =>
                        run(async () => {
                            if (window.confirm('Discard the draft, with everyone’s edits in it?')) {
                                await api.discardDraft(project, etag as string)
                                await reload()
                                setNotice('Discarded.')
                            }
                        })
                    }
                />
            )}

            {canConfigure && draft?.status === 'pending_approval' && (
                <Pending
                    draft={draft}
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
                                etag as string,
                                acknowledged
                            )

                            await reload()
                            setAcknowledged(false)
                            setNotice(
                                outcome.status === 'published'
                                    ? `Published as revision ${outcome.number}.`
                                    : null
                            )
                        })
                    }
                    onReject={(withdraw) =>
                        run(async () => {
                            await api.rejectRevision(
                                project,
                                draft.id,
                                etag as string,
                                withdraw ? undefined : reason
                            )
                            await reload()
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
            {conflict && (
                <Button onClick={() => run(reload)} disabled={busy}>
                    Load the latest configuration
                </Button>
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
    draft: Draft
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
    const { draft, me, busy } = props
    const wrote = draft.editors.includes(me.user.id)

    return (
        <section className="space-y-3">
            <h2 className="text-xl font-semibold">Waiting for approval</h2>
            <p>
                It touches a protected environment
                {draft.changeSummary &&
                    ` (${draft.changeSummary.added} added, ${draft.changeSummary.removed} removed, ${draft.changeSummary.changed} changed)`}
                , so someone who can publish and did not write it approves it.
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
                    <label className="flex items-center gap-2 text-sm">
                        <input
                            type="checkbox"
                            checked={props.acknowledged}
                            onChange={(event) => props.onAcknowledged(event.target.checked)}
                        />
                        I have read its warnings.
                    </label>
                    <Button onClick={props.onApprove} disabled={busy}>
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
