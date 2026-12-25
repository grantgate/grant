// SPDX-License-Identifier: Apache-2.0
// Confirming what a chat button asked for (08 §10.2, D-12.23). The link says what was pressed; whoever is
// signed in here is the requester, and the run starts through the same route as any other. Opening the page
// starts nothing.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, useParams } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { ApiError, api, apiFor, type LinkView, pastClockSkew, type RunRequest } from '../api.ts'
import { Button, ConfirmWithPasskey, ErrorNote, Page, useShown } from '../ui.tsx'
import {
    blocking,
    type Filled,
    InputFields,
    type InputIssue,
    initialValues,
    inputValues,
    pointerOf,
    unreadable
} from './link-inputs.tsx'

const TITLE = 'Confirm in Grant'

const OUTDATED = {
    release_changed: 'This card is out of date: the release has changed since it was posted.',
    action_unavailable: 'This card is out of date: that action is not available for this release any more.',
    project_archived: 'This project is archived, so nothing can be run in it.',
    config_invalid:
        'Grant cannot read this project’s published configuration. Ask a project builder to publish it again.'
}

export function ConfirmLink() {
    const { token } = useParams({ strict: false }) as { token: string }
    const link = useQuery({ queryKey: ['link', token], queryFn: () => api.openLink(token) })

    // These two before what was read earlier: another tab signed out, or changed organization.
    if (link.error instanceof ApiError && link.error.status === 401) {
        return <Navigate to="/login" search={{ next: `/l/${token}` }} />
    }

    if (link.error instanceof ApiError && link.error.code === 'auth.organization_changed') {
        return <SwitchOrganization error={link.error} />
    }

    if (link.data) return <Confirm view={link.data} token={token} />

    return <Page title={TITLE}>{link.isPending ? 'Loading…' : <ErrorNote error={link.error} />}</Page>
}

/** The link is another organization's of this person: switching is one press. */
function SwitchOrganization({ error }: { error: ApiError }) {
    const queryClient = useQueryClient()
    const me = useQuery({ queryKey: ['me'], queryFn: api.me })
    const id = String(error.body.organizationId)
    const name = me.data?.organizations.find((organization) => organization.id === id)?.name
    const change = useMutation({
        mutationFn: () => api.setActiveOrganization(id),
        onSuccess: () => queryClient.resetQueries()
    })

    return (
        <Page title={TITLE}>
            <ErrorNote error={error} />
            <Button disabled={change.isPending} onClick={() => change.mutate()}>
                Switch to {name ?? 'that organization'}
            </Button>
            <ErrorNote error={change.error} />
        </Page>
    )
}

/** What the server asks to have typed, and the header that says it was. */
interface Typed {
    expected: string
    headerValue: string
    warnings?: Array<{ ruleId: string; reason: string }>
}

const asksForWords = (error: ApiError) =>
    error.code === 'run.confirm_required' && typeof error.body.expected === 'string'

/** A run as a refusal names it: the one that holds a lock, or that bars another run. */
interface Holder {
    id: string
    number: number
    status: string
}

/** Another run has the lock: which, where the API says, and what to do about it. */
function lockHeld(holder: Holder | undefined, label: string) {
    const again = `then press Run ${label} again.`

    if (!holder) {
        return `Another run holds the lock this action needs, so nothing was run. Wait until it ends, ${again}`
    }

    const said = `Run #${holder.number} holds the lock this action needs and is ${holder.status.replaceAll('_', ' ')}, so nothing was run. Wait until it ends, ${again}`

    // A run that has started cannot be cancelled here or anywhere in Grant.
    return holder.status === 'running'
        ? said
        : `${said} While it has not been sent to your provider, its requester, a project admin or an organization owner or admin can also cancel it. Grant has no button for that yet: it is POST /api/v1/runs/${holder.id}/cancel, signed in.`
}

/** What was asked for, as the page shows it. */
interface Asked {
    label: string
    tag: string
    environment: string | undefined
}

/** The run for which the action allows no other of this build, and what that leaves to do. */
function noRerun({ number, status }: Holder, { label, tag, environment }: Asked) {
    const build = `this build of ${tag}${environment ? ` on ${environment}` : ''}`

    if (status === 'succeeded') {
        return `Run #${number} of ${label} has already succeeded for ${build}, so nothing was run. Running it again takes a new build of ${tag}, or another release.`
    }

    const state = status === 'awaiting_approval' ? 'is waiting for approval' : 'is still under way'

    return `Run #${number} of ${label} for ${build} ${state}, so nothing was run. Wait for it, and press Run ${label} again if it does not succeed.`
}

/** What is said of a refusal: in the page's own words where the API's are written for a program. */
function told(error: Error | null, sent: string | undefined, { label, tag, environment }: Asked) {
    if (!(error instanceof ApiError)) return error

    if (error.code === 'run.lock_conflict') {
        return { message: lockHeld(error.body.holder as Holder | undefined, label) }
    }

    // The API says what to ask for, and not that this is why nothing happened.
    if (error.code === 'run.not_in_run_list') {
        return {
            message:
                error.body.teamsOnly === true
                    ? `Nobody can run ${label} yet, so nothing was run: its run guard names only teams. Team-only guards are not supported yet. Ask a project admin to name roles or verified emails in it.`
                    : `You are not allowed to run ${label}, so nothing was run. Ask a project admin to allow your role or verified email in the action’s run guard.`
        }
    }

    const blocker = error.body.blockedBy as Holder | undefined

    if (error.code === 'run.rerun_not_allowed' && blocker) {
        return { message: noRerun(blocker, { label, tag, environment }) }
    }

    // The button under the note confirms in place.
    if (error.code === 'auth.step_up_required') {
        return {
            message: 'This action needs a passkey confirmation from the last 5 minutes. Nothing was run.'
        }
    }

    if (error.code === 'auth.passkey_required') {
        return {
            // With the code, the note links to where one is added.
            code: error.code,
            message: `This action needs a passkey confirmation, and you have no passkey yet. Nothing was run. Add one, then press Run ${label} again.`
        }
    }

    if (error.code === 'auth.passkey_unavailable') {
        return {
            message:
                'This action needs a passkey confirmation, and this server cannot take passkeys. Nothing was run. Ask whoever runs Grant to fix that.'
        }
    }

    if (error.code !== 'run.confirm_required') return error

    // The field above names the words to type.
    if (asksForWords(error)) return null

    return {
        message:
            sent === 'yes'
                ? `Grant did not get the confirmation. Press Run ${label} again. If this repeats, ask your administrator whether a proxy in front of Grant removes the X-Grant-Confirm header.`
                : `The confirmation this action needs has changed. Press Run ${label} again.`
    }
}

/** A press as it was sent: sent again, it is this and not what the form holds by then. */
interface Press {
    request: RunRequest
    confirm: string
    /** What the page showed when it was pressed. */
    holds: string
    /** Sent after a confirmation. */
    confirmed?: boolean
}

function Confirm({ view, token }: { view: LinkView; token: string }) {
    const queryClient = useQueryClient()
    const [typed, setTyped] = useState<Typed | null>(null)
    const [words, setWords] = useState('')
    const [reason, setReason] = useState('')
    // Only what was touched is kept: fields of a configuration published since still start at their defaults.
    const [touched, setTouched] = useState<Filled>({})
    const { action, environment, release, project, requester } = view
    const fields = action?.inputs ?? []
    const filled = { ...initialValues(fields), ...touched }
    const blocked = blocking(fields)
    const unread = unreadable(fields, filled)

    const shown = useShown()
    const [confirming, setConfirming] = useState(false)
    const holds = JSON.stringify([
        view.configRevisionId,
        view.pressedRevision,
        view.outdated,
        reason,
        touched
    ])
    const run = useMutation({
        // Pinned to the organization and the person shown: a switch in another tab refuses the request.
        mutationFn: ({ request, confirm, confirmed }: Press) => {
            const client = apiFor(view.organizationId, requester.id)
            const send = () => client.startRun(request, view.link.id, confirm)

            return confirmed ? pastClockSkew(send, () => shown.current) : send()
        },
        onError: (error) => {
            if (!(error instanceof ApiError)) return

            if (error.code === 'run.confirm_required') {
                // Without words to type, a plain confirm is what is asked for now.
                setTyped(asksForWords(error) ? (error.body as unknown as Typed) : null)
                if (!asksForWords(error)) setWords('')
            }

            if (
                error.status === 401 ||
                error.code === 'run.stale_revision' ||
                error.code === 'auth.session_changed' ||
                error.code === 'auth.organization_changed'
            ) {
                void queryClient.invalidateQueries({ queryKey: ['link', token] })
            }
        }
    })
    // Held still while a passkey is asked for, and until what it confirmed has been answered.
    const held = confirming || (run.isPending && run.variables.confirmed === true)
    const refused = run.error instanceof ApiError ? run.error : null
    const issues = refused?.code === 'validation.failed' ? ((refused.body.errors ?? []) as InputIssue[]) : []
    // What no field shows is listed with the refusal.
    const elsewhere = issues.filter((issue) => !fields.some((field) => pointerOf(field) === issue.pointer))
    const toRelease = (
        <p className="text-sm">
            <Link
                to="/projects/$project/releases/$releaseId"
                params={{ project: project.slug, releaseId: release.id }}
                className="underline"
            >
                Open the release
            </Link>
        </p>
    )

    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (blocked.length > 0 || unread.length > 0) return

        const inputs = inputValues(fields, touched)

        run.mutate({
            holds,
            confirm: typed?.headerValue ?? 'yes',
            request: {
                releaseId: release.id,
                releaseRevision: view.pressedRevision,
                actionId: action?.id ?? '',
                environmentId: environment?.id ?? null,
                rev: view.configRevisionId ?? '',
                ...(reason.trim() && { reason: reason.trim() }),
                ...(inputs && { inputs })
            }
        })
    }

    return (
        <Page title={TITLE}>
            <dl className="space-y-1 text-sm">
                <Fact label="Action">{action?.label ?? 'Not available'}</Fact>
                {environment && (
                    <Fact label="Environment">
                        {environment.name}
                        {environment.protected && ' (protected)'}
                    </Fact>
                )}
                <Fact label="Release">
                    {release.tag} (version {release.version})
                </Fact>
                <Fact label="Project">{project.name}</Fact>
                <Fact label="Requested by">
                    {requester.name} ({requester.email})
                </Fact>
            </dl>

            {run.data ? (
                <p role="status">
                    Run #{run.data.run.number} was created. Status: {run.data.run.status.replaceAll('_', ' ')}
                    .
                </p>
            ) : view.outdated || !action ? (
                <p role="alert">{OUTDATED[view.outdated ?? 'action_unavailable']}</p>
            ) : (
                <form onSubmit={submit}>
                    <fieldset disabled={held} className="space-y-3">
                        {typed?.warnings?.map((warning) => (
                            <p key={warning.ruleId} className="text-sm font-medium">
                                Warning: {warning.reason}
                            </p>
                        ))}
                        <InputFields
                            fields={fields}
                            filled={filled}
                            issues={[...issues, ...unread]}
                            onFill={(key, value) => setTouched((now) => ({ ...now, [key]: value }))}
                        />
                        {typed && (
                            <label className="block text-sm">
                                Type <strong className="whitespace-pre-wrap">{typed.expected}</strong> to
                                confirm
                                <input
                                    name="confirm"
                                    value={words}
                                    onChange={(event) => setWords(event.target.value)}
                                    autoComplete="off"
                                    className="mt-1 w-full rounded-md border px-2 py-1"
                                />
                            </label>
                        )}
                        <label className="block text-sm">
                            Reason (some actions require one)
                            <textarea
                                name="reason"
                                value={reason}
                                maxLength={1000}
                                onChange={(event) => setReason(event.target.value)}
                                className="mt-1 w-full rounded-md border px-2 py-1"
                            />
                        </label>
                        {blocked.length > 0 && (
                            <p role="alert" className="text-sm">
                                This action cannot be run yet: Grant cannot take{' '}
                                {blocked.map((field) => `“${field.label}”`).join(', ')}. Ask a project builder
                                to change the action.
                            </p>
                        )}
                        <Button
                            type="submit"
                            disabled={
                                run.isPending ||
                                blocked.length > 0 ||
                                unread.length > 0 ||
                                (typed !== null && words.trim() !== typed.expected)
                            }
                        >
                            Run {action.label}
                        </Button>
                    </fieldset>
                </form>
            )}

            {refused?.code === 'idempotency.mismatch' ? (
                <p role="alert" className="text-sm">
                    This link already asked for a run. Open the release to see it, or press the button on the
                    card again to ask for another.
                </p>
            ) : (
                <ErrorNote
                    error={told(run.error, run.variables?.confirm, {
                        label: action?.label ?? 'it',
                        tag: release.tag,
                        environment: environment?.name
                    })}
                />
            )}
            {elsewhere.map((issue) => (
                <p key={issue.pointer + issue.message} className="text-sm">
                    <code>{issue.pointer}</code> {issue.message}
                </p>
            ))}
            {/* Sent as refused, under the link's own idempotency key, so it cannot run twice. Not offered, nor
                sent, once the page shows something else. */}
            {refused?.code === 'auth.step_up_required' && run.variables?.holds === holds && (
                <ConfirmWithPasskey
                    userId={requester.id}
                    begin={() => {
                        const sent = run.variables as Press
                        setConfirming(true)

                        return (confirmed) => {
                            setConfirming(false)
                            if (confirmed) run.mutate({ ...sent, confirmed: true })
                        }
                    }}
                />
            )}
            {toRelease}
        </Page>
    )
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div className="flex gap-2">
            <dt className="w-28 shrink-0 font-medium">{label}</dt>
            <dd>{children}</dd>
        </div>
    )
}
