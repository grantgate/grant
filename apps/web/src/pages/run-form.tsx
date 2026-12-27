// SPDX-License-Identifier: Apache-2.0
// Confirming a run and sending it (05 §6, 08 §10.2): what is asked for, the inputs, a reason, the words to type,
// a passkey confirmation and what a refusal says. The chat link and the release page use it. The run starts
// through `POST /runs`, which decides; nothing is sent until the person presses.

import { useMutation } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useState } from 'react'
import { ApiError, apiFor, type LinkInput, pastClockSkew, type RunRequest } from '../api.ts'
import { Button, ConfirmWithPasskey, ErrorNote, useShown } from '../ui.tsx'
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

/** What is to be run, as the page that asks has it. */
export interface Asking {
    /** What `POST /runs` is asked for, with what the form holds added. */
    request: Omit<RunRequest, 'reason' | 'inputs'>
    /** The Idempotency-Key of every try made from this form, so that they start one run. */
    key: string
    /** The `X-Grant-Confirm` of a press, until the server asks for words. */
    confirm: string
    /** The organization and the person the page shows. */
    organizationId: string
    viewerId: string
    fields: LinkInput[]
    /** The action's label, the release's tag and the environment's name, as a refusal names them. */
    label: string
    tag: string
    environment: string | undefined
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

export function RunForm({
    asking,
    unavailable,
    mismatch,
    onRefused
}: {
    asking: Asking
    /** Why nothing can be run any more, shown in place of the form. */
    unavailable: string | undefined
    /** What is said when the key was used for another request before. */
    mismatch: string
    /** Called with every refusal, so that the page can read again what it shows. */
    onRefused?: (error: Error) => void
}) {
    const [typed, setTyped] = useState<Typed | null>(null)
    const [words, setWords] = useState('')
    const [reason, setReason] = useState('')
    // Only what was touched is kept: fields of a configuration published since still start at their defaults.
    const [touched, setTouched] = useState<Filled>({})
    const { fields, label, tag, environment } = asking
    const filled = { ...initialValues(fields), ...touched }
    const blocked = blocking(fields)
    const unread = unreadable(fields, filled)

    const shown = useShown()
    const [confirming, setConfirming] = useState(false)
    const holds = JSON.stringify([asking.request, unavailable, reason, touched])
    const run = useMutation({
        // Pinned to the organization and the person shown: a switch in another tab refuses the request.
        mutationFn: ({ request, confirm, confirmed }: Press) => {
            const client = apiFor(asking.organizationId, asking.viewerId)
            const send = () => client.startRun(request, asking.key, confirm)

            return confirmed ? pastClockSkew(send, () => shown.current) : send()
        },
        onError: (error) => {
            if (error instanceof ApiError && error.code === 'run.confirm_required') {
                // Without words to type, a plain confirm is what is asked for now.
                setTyped(asksForWords(error) ? (error.body as unknown as Typed) : null)
                if (!asksForWords(error)) setWords('')
            }

            onRefused?.(error)
        }
    })
    // Held still while a passkey is asked for, and until what it confirmed has been answered.
    const held = confirming || (run.isPending && run.variables.confirmed === true)
    const refused = run.error instanceof ApiError ? run.error : null
    const issues = refused?.code === 'validation.failed' ? ((refused.body.errors ?? []) as InputIssue[]) : []
    // What no field shows is listed with the refusal.
    const elsewhere = issues.filter((issue) => !fields.some((field) => pointerOf(field) === issue.pointer))
    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (blocked.length > 0 || unread.length > 0) return

        const inputs = inputValues(fields, touched)

        run.mutate({
            holds,
            confirm: typed?.headerValue ?? asking.confirm,
            request: {
                ...asking.request,
                ...(reason.trim() && { reason: reason.trim() }),
                ...(inputs && { inputs })
            }
        })
    }

    return (
        <>
            {run.data ? (
                <p role="status">
                    Run #{run.data.run.number} was created. Status: {run.data.run.status.replaceAll('_', ' ')}
                    .
                </p>
            ) : unavailable ? (
                <p role="alert">{unavailable}</p>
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
                            Run {label}
                        </Button>
                    </fieldset>
                </form>
            )}

            {refused?.code === 'idempotency.mismatch' ? (
                <p role="alert" className="text-sm">
                    {mismatch}
                </p>
            ) : (
                <ErrorNote error={told(run.error, run.variables?.confirm, { label, tag, environment })} />
            )}
            {elsewhere.map((issue) => (
                <p key={issue.pointer + issue.message} className="text-sm">
                    <code>{issue.pointer}</code> {issue.message}
                </p>
            ))}
            {/* Sent as refused, under the form's own idempotency key, so it cannot run twice. Not offered, nor
                sent, once the page shows something else. */}
            {refused?.code === 'auth.step_up_required' && run.variables?.holds === holds && (
                <ConfirmWithPasskey
                    userId={asking.viewerId}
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
        </>
    )
}

/** What a run is asked for, above the form. */
export function AskedFor({
    action,
    environment,
    release,
    project,
    requester
}: {
    action: string | undefined
    environment: { name: string; protected: boolean } | null
    release: { tag: string; version: string }
    project: { name: string }
    requester: { name: string; email: string }
}) {
    return (
        <dl className="space-y-1 text-sm">
            <Fact label="Action">{action ?? 'Not available'}</Fact>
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
    )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="flex gap-2">
            <dt className="w-28 shrink-0 font-medium">{label}</dt>
            <dd>{children}</dd>
        </div>
    )
}
