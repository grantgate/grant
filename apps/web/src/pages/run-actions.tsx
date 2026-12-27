// SPDX-License-Identifier: Apache-2.0
// What a person can do about a run on its page (05 §7): approve or reject it while it waits, and cancel it
// before it is sent. Only what the run's answer and the person's roles allow is offered; the server decides,
// and the run is read again after every press.

import { CANCELLABLE_RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { ApiError, apiFor, pastClockSkew, type RunBlocked, type RunDetail, type RunPress } from '../api.ts'
import type { PinnedOrganization } from '../org-gate.tsx'
import { type ProjectAccess, useProjectPermissions } from '../project-access.ts'
import { AccessNote } from '../project-access-note.tsx'
import { ErrorNote, useShown } from '../ui.tsx'
import { providerOf } from './run-story.ts'
import { nameOf } from './run-who.tsx'
import { timeText } from './shown.ts'

/** The longest comment the server keeps. */
const MAX_COMMENT = 2000

const RECORDED = {
    approve: 'Your approval is recorded.',
    reject: 'The run is rejected.',
    cancel: 'The run is cancelled.'
}

const STEP_UP = 'auth.step_up_required'

/** Refusals of an approval alone: a rejection is judged without them. */
const APPROVE_ONLY = ['project.archived', 'run.unavailable', 'run.freeze_active', 'run.policy_unavailable']

/**
 * Whether the person may cancel this run now. The answer has no word on it, so this is the server's rule by the
 * person's roles: whoever asked, and of others those who run the project (12 §12.3).
 */
export function useCanCancel(run: RunDetail, project: string, organization: PinnedOrganization) {
    // `project.access.manage` is held by a project admin and an owner or admin of the organization alone.
    const access = useProjectPermissions(project, organization)
    const own = run.requester.id === organization.viewer
    const by = own || access.permissions?.includes('project.access.manage') === true

    return {
        can: cancellable(run) && by,
        /** Set where the answer hangs on the roles. */
        roles: cancellable(run) && !own ? access : undefined
    }
}

const cancellable = ({ status }: RunDetail) =>
    (CANCELLABLE_RUN_STATUSES as readonly RunStatus[]).includes(status)

/** Cancelling one's own request while it waits is taking it back. */
export const withdraws = (run: RunDetail, viewer: string) =>
    run.status === 'awaiting_approval' && run.requester.id === viewer

/** One press at a time: what was sent, what came of it, and the ways on from a refusal. */
function usePress(run: RunDetail, organization: PinnedOrganization, onDone?: () => void) {
    const queryClient = useQueryClient()
    const shown = useShown()
    const press = useMutation({
        mutationFn: ({ sent, confirmed }: { sent: RunPress; confirmed?: boolean }) => {
            const client = apiFor(organization.id, organization.viewer)
            const send = () => client.decideRun(run.id, sent)

            return confirmed ? pastClockSkew(send, () => shown.current) : send()
        },
        onSuccess: onDone,
        // Whatever came of it: a refusal says that the run is not as the page has it.
        onSettled: () =>
            Promise.all(
                ['run', 'runs'].map((key) =>
                    queryClient.invalidateQueries({ queryKey: [key, organization.id] })
                )
            )
    })

    return press
}

type Press = ReturnType<typeof usePress>

/** What came of a press. A refusal stays, though the run read again may no longer offer the button. */
function Outcome({ press, organization }: { press: Press; organization: PinnedOrganization }) {
    const said = useRef<HTMLParagraphElement>(null)
    const { error, variables, isSuccess } = press
    // The buttons that held the focus are gone, or about to be.
    useEffect(() => {
        if (isSuccess) said.current?.focus()
    }, [isSuccess])
    // Unheard, or not finished: sending the same again never records it twice.
    const again = error && (!(error instanceof ApiError) || error.status >= 500)

    return (
        <>
            {/* Always there, so that what appears in it is read out. */}
            <p ref={said} tabIndex={-1} role="status">
                {press.isSuccess && variables && RECORDED[variables.sent.kind]}
            </p>
            <ErrorNote
                error={error}
                confirm={{
                    userId: organization.viewer,
                    begin: () => (confirmed) => {
                        if (confirmed && variables) press.mutate({ ...variables, confirmed: true })
                    }
                }}
            >
                {again && variables && (
                    <p>
                        <Button size="s" disabled={press.isPending} onClick={() => press.mutate(variables)}>
                            Send again
                        </Button>
                    </p>
                )}
            </ErrorNote>
        </>
    )
}

/** Why the reader cannot decide, in the page's words where the API's title is not a sentence for them. */
function why({ code, title, decision, freezeReason, freezeEndsAt }: RunBlocked): ReactNode {
    if (code === 'approval.duplicate')
        return `You have already ${decision === 'rejected' ? 'rejected' : 'approved'} this run.`
    if (code === 'auth.forbidden')
        return 'Only an approver of this project can decide on this run. A project admin can give you the role.'
    if (code === 'approval.self_approval') return 'You asked for this run, so someone else decides on it.'
    if (code === 'approval.not_eligible') return 'You are not one of those who can decide on this run.'
    if (code === 'auth.passkey_required')
        return (
            <>
                Deciding here needs a passkey, and you have none yet.{' '}
                <a href="/account/passkeys" target="_blank" rel="noopener" className="underline">
                    Add a passkey
                </a>
                , then read this page again.
            </>
        )
    const more = [
        // A freeze's reason is as its writer put it.
        freezeReason?.replace(/([^.!?…])$/, '$1.'),
        freezeEndsAt && `It ends ${timeText(freezeEndsAt)}.`
    ]

    return [`${title}.`, ...more].filter(Boolean).join(' ')
}

/** Who the configuration lets approve: roles, and how many people it names, never who. */
function approversText({ roles, named }: { roles: string[]; named: number }) {
    const who = [
        roles.length > 0 && `the role ${roles.map((role) => role.replaceAll('_', ' ')).join(' or ')}`,
        named > 0 && `${named} named ${named === 1 ? 'person' : 'people'}`
    ].filter(Boolean)

    return who.length > 0 ? `Who can approve: ${who.join(', or ')}.` : undefined
}

type DecideProps = { run: RunDetail; organization: PinnedOrganization }

/** Approve or reject, while the run waits. It stays mounted, to say what came of a press. */
export function Decide({ run, organization }: DecideProps) {
    const press = usePress(run, organization)
    const [comment, setComment] = useState('')
    const [rejecting, setRejecting] = useState(false)
    const [reason, setReason] = useState('')
    const rejectButton = useRef<HTMLButtonElement>(null)
    const returning = useRef(false)
    useEffect(() => {
        if (!rejecting && returning.current) rejectButton.current?.focus()
        returning.current = rejecting
    }, [rejecting])
    const approval = run.status === 'awaiting_approval' ? run.approval : null
    const mine = approval?.mine
    const blocked = mine?.blocked
    // Refused for want of a fresh passkey only: the press asks for it.
    const stepUp = blocked?.code === STEP_UP
    const decided = blocked?.code === 'approval.duplicate'
    // `blocked` tells why approving is refused. Where that does not bear on rejecting, `canReject` may be false
    // for want of a fresh passkey alone, which the press asks for: the server judges it.
    const mayReject = mine?.canReject || stepUp || APPROVE_ONLY.includes(blocked?.code ?? '')
    const have = approval ? (approval.counting ?? run.approvals.recorded) : 0
    const approvers = approval?.approvers && approversText(approval.approvers)
    const busy = press.isPending
    const approve = () =>
        press.mutate({ sent: { kind: 'approve', ...(comment.trim() && { comment: comment.trim() }) } })
    const reject = (event: FormEvent) => {
        event.preventDefault()
        if (reason.trim()) press.mutate({ sent: { kind: 'reject', comment: reason.trim() } })
    }

    return (
        <div className="decide">
            {approval && mine && (
                <section aria-labelledby="decide">
                    <h2 className="h" id="decide">
                        Your decision
                    </h2>
                    {approvers && <p className="text-ink-soft">{approvers}</p>}
                    {blocked && !stepUp && <p id="why">{why(blocked)}</p>}
                    {stepUp && <p>You are asked to confirm with your passkey when you press.</p>}
                    {!decided && !rejecting && (
                        <>
                            {(mine.canApprove || stepUp) && (
                                <label className="control">
                                    <span className="label">
                                        Comment <span className="text-ink-soft">optional</span>
                                    </span>
                                    <input
                                        className="input"
                                        value={comment}
                                        maxLength={MAX_COMMENT}
                                        onChange={(event) => setComment(event.target.value)}
                                    />
                                </label>
                            )}
                            <div className="press__buttons">
                                <button
                                    ref={rejectButton}
                                    type="button"
                                    className="btn"
                                    disabled={busy || !mayReject}
                                    aria-describedby={!mayReject ? 'why' : undefined}
                                    onClick={() => setRejecting(true)}
                                >
                                    Reject…
                                </button>
                                <Button
                                    variant="main"
                                    busy={busy}
                                    disabled={!(mine.canApprove || stepUp)}
                                    aria-describedby={blocked && !stepUp ? 'why' : undefined}
                                    onClick={approve}
                                >
                                    {have + 1 >= approval.required
                                        ? 'Approve and run'
                                        : `Approve (${have + 1} of ${approval.required})`}
                                </Button>
                            </div>
                        </>
                    )}
                    {!decided && rejecting && (
                        <form
                            onSubmit={reject}
                            onKeyDown={(event) => event.key === 'Escape' && setRejecting(false)}
                        >
                            <label className="control">
                                <span className="label">
                                    Why not?{' '}
                                    <span className="text-ink-soft">{nameOf(run.requester)} can read it</span>
                                </span>
                                <textarea
                                    // The form was just asked for: its field is where the person goes on.
                                    // biome-ignore lint/a11y/noAutofocus: opened by their own press
                                    autoFocus
                                    required
                                    className="input"
                                    value={reason}
                                    maxLength={MAX_COMMENT}
                                    onChange={(event) => setReason(event.target.value)}
                                />
                            </label>
                            <div className="press__buttons">
                                <Button onClick={() => setRejecting(false)}>Cancel</Button>
                                <Button
                                    type="submit"
                                    variant="danger-main"
                                    busy={busy}
                                    disabled={!reason.trim()}
                                >
                                    Reject
                                </Button>
                            </div>
                        </form>
                    )}
                </section>
            )}
            <Outcome press={press} organization={organization} />
        </div>
    )
}

type CancelProps = DecideProps & {
    open: boolean
    onClose: () => void
    roles: ProjectAccess | undefined
    /** Its send may still be on its way. */
    inFlight: boolean
}

/** The press that cancels, asked for in the head. It stays mounted, to say what came of it. */
export function Cancel({ run, organization, open, onClose, roles, inFlight }: CancelProps) {
    const press = usePress(run, organization, onClose)
    const [comment, setComment] = useState('')
    const [confirmed, setConfirmed] = useState(false)
    const heading = useRef<HTMLHeadingElement>(null)
    useEffect(() => {
        if (open) heading.current?.focus()
    }, [open])
    const withdraw = withdraws(run, organization.viewer)
    // Claimed to be sent, with no word of it: cancelling here does not stop it there.
    const unsure = run.dispatchUncertain
    const submit = (event: FormEvent) => {
        event.preventDefault()
        press.mutate({
            sent: {
                kind: 'cancel',
                ...(comment.trim() && { comment: comment.trim() }),
                ...(unsure && { confirmMayStillBeRunning: confirmed })
            }
        })
    }

    return (
        <div className="decide">
            {roles && <AccessNote access={roles} unknown="So this page cannot offer to cancel this run." />}
            {open && (
                <form
                    aria-labelledby="cancel"
                    onSubmit={submit}
                    onKeyDown={(event) => event.key === 'Escape' && onClose()}
                >
                    <h2 className="h" id="cancel" ref={heading} tabIndex={-1}>
                        {withdraw ? 'Withdraw this request?' : `Cancel run #${run.number}?`}
                    </h2>
                    {unsure ? (
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={confirmed}
                                onChange={(event) => setConfirmed(event.target.checked)}
                            />
                            <span>
                                It may be running at {providerOf(run.executor)}. Cancel it in Grant all the
                                same: that does not stop it there.
                            </span>
                        </label>
                    ) : (
                        <p>It has not been sent, so nothing runs.</p>
                    )}
                    <label className="control">
                        <span className="label">
                            Comment <span className="text-ink-soft">optional</span>
                        </span>
                        <input
                            className="input"
                            value={comment}
                            maxLength={MAX_COMMENT}
                            onChange={(event) => setComment(event.target.value)}
                        />
                    </label>
                    {/* By this browser's clock, so a word only: the server judges whether it is too soon. */}
                    {unsure && inFlight && (
                        <p id="in-flight">
                            Grant may still be sending it. If cancelling is refused, try again in a moment.
                        </p>
                    )}
                    <div className="press__buttons">
                        <Button onClick={onClose}>Keep it</Button>
                        <Button
                            type="submit"
                            variant="danger-main"
                            busy={press.isPending}
                            disabled={unsure && !confirmed}
                            aria-describedby={unsure && inFlight ? 'in-flight' : undefined}
                        >
                            {withdraw ? 'Withdraw request' : 'Cancel run'}
                        </Button>
                    </div>
                </form>
            )}
            <Outcome press={press} organization={organization} />
        </div>
    )
}
