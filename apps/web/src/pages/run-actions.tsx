// SPDX-License-Identifier: Apache-2.0
// What a person can do about a run on its page (05 §7): approve or reject it while it waits, and cancel it
// before it is sent. Only what the run's answer and the person's roles allow is offered; the server decides,
// and the run is read again after every press.

import { CANCELLABLE_RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { ApiError, apiFor, pastClockSkew, type RunBlocked, type RunDetail, type RunPress } from '../api.ts'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { type ProjectAccess, useProjectPermissions } from '../project-access.ts'
import { AccessNote } from '../project-access-note.tsx'
import { ErrorNote, useShown } from '../ui.tsx'
import { providerOf } from './run-story.ts'
import { nameOf } from './run-who.tsx'
import { timeText } from './shown.ts'

/** The longest comment the server keeps. */
const MAX_COMMENT = 2000

/** Said where nothing can be sent any more. */
export const STOPPED = 'This page stopped, so nothing can be sent from it.'

export function recorded(sent: RunPress, step = 'The step') {
    if (sent.kind === 'approve') return 'Your approval is recorded.'
    if (sent.kind === 'reject') return 'The run is rejected.'
    if (sent.kind === 'cancel') return 'The run is cancelled.'
    if (sent.kind === 'finish') return `The run is recorded as ${sent.status}.`

    return `${step} is ${sent.checked ? 'ticked' : 'unticked'}.`
}

const STEP_UP = 'auth.step_up_required'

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

const cancellable = ({ status }: Pick<RunDetail, 'status'>) =>
    (CANCELLABLE_RUN_STATUSES as readonly RunStatus[]).includes(status)

/** Cancelling one's own request while it waits is taking it back. */
export const withdraws = (run: RunDetail, viewer: string) =>
    run.status === 'awaiting_approval' && run.requester.id === viewer

type PressOptions = {
    onDone?: (sent: RunPress) => void
    /** Presses of one scope are sent in turn. */
    scope?: string
}

/** One press at a time: what was sent, what came of it, and the ways on from a refusal. */
export function usePress(
    run: RunDetail,
    organization: PinnedOrganization,
    { onDone, scope }: PressOptions = {}
) {
    const queryClient = useQueryClient()
    const shown = useShown()
    const askAgain = useAskAgainWhenRefused()
    const press = useMutation({
        ...(scope && { scope: { id: scope } }),
        mutationFn: ({ sent, confirmed }: { sent: RunPress; confirmed?: boolean }) => {
            const client = apiFor(organization.id, organization.viewer)
            const send = () => client.decideRun(run.id, sent)

            return confirmed ? pastClockSkew(send, () => shown.current) : send()
        },
        onSuccess: (_, { sent }) => onDone?.(sent),
        onError: (error) => askAgain(error),
        // Whatever came of it: a refusal says that the run is not as the page has it. Not waited for, so that
        // what came of the press is said however long the read takes.
        onSettled: () => {
            for (const key of ['run', 'runs'])
                void queryClient.invalidateQueries({ queryKey: [key, organization.id] })
        }
    })

    return press
}

type Press = ReturnType<typeof usePress>

type RefusalProps = {
    press: Press
    organization: PinnedOrganization
    /** What is said of the refusal, where not in the API's words. */
    words?: (error: unknown) => unknown
    /** False where the person has put the press away: what came of it is still said. */
    mayResend?: boolean
}

/** A refused press, and the ways on from it. */
export function Refusal({ press, organization, words, mayResend = true }: RefusalProps) {
    const { error, variables } = press
    const { viewer, stopped } = organization
    // Unheard, or not finished: sending the same again never records it twice.
    const again = error && (!(error instanceof ApiError) || error.status >= 500)
    const begin = () => (confirmed: boolean) => {
        if (confirmed && variables) press.mutate({ ...variables, confirmed: true })
    }

    return (
        <ErrorNote
            error={words ? words(error) : error}
            confirm={stopped ? undefined : { userId: viewer, begin }}
        >
            {again && mayResend && variables && (
                <p>
                    <Button
                        size="s"
                        disabled={press.isPending || stopped}
                        onClick={() => press.mutate(variables)}
                    >
                        Send again
                    </Button>
                </p>
            )}
        </ErrorNote>
    )
}

/** What came of a press. A refusal stays, though the run read again may no longer offer the button. */
export function Outcome(props: RefusalProps) {
    const said = useRef<HTMLParagraphElement>(null)
    const { variables, isSuccess } = props.press
    // The buttons that held the focus are gone, or about to be.
    useEffect(() => {
        if (isSuccess) said.current?.focus()
    }, [isSuccess])

    return (
        <>
            {/* Always there, so that what appears in it is read out. */}
            <p ref={said} tabIndex={-1} role="status">
                {isSuccess && variables && recorded(variables.sent)}
            </p>
            <Refusal {...props} />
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
    // Also what was just sent: the run read before it may still offer the buttons.
    const decided = blocked?.code === 'approval.duplicate' || press.isSuccess
    const held = organization.stopped
    const rejectBlocked = mine?.rejectBlocked
    const rejectStepUp = rejectBlocked?.code === STEP_UP
    const mayReject = mine?.canReject || rejectStepUp
    const reasons = held ? STOPPED : blocked && !stepUp ? why(blocked) : undefined
    // Rejecting's own reason, where it is not the one said already.
    const alsoWhy =
        !held && !mayReject && rejectBlocked && rejectBlocked.code !== blocked?.code
            ? rejectBlocked
            : undefined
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
                    {reasons && <p id="why">{reasons}</p>}
                    {alsoWhy && <p id="why-reject">{why(alsoWhy)}</p>}
                    {!held && !decided && (stepUp || rejectStepUp) && (
                        <p>You are asked to confirm with your passkey when you press.</p>
                    )}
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
                                    disabled={busy || held || !mayReject}
                                    aria-describedby={
                                        held || !mayReject ? (alsoWhy ? 'why-reject' : 'why') : undefined
                                    }
                                    onClick={() => setRejecting(true)}
                                >
                                    Reject…
                                </button>
                                <Button
                                    variant="main"
                                    busy={busy}
                                    disabled={held || !(mine.canApprove || stepUp)}
                                    aria-describedby={reasons ? 'why' : undefined}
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
                                    disabled={held || !reason.trim()}
                                    aria-describedby={held ? 'why' : undefined}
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

/** A cancellation's refusal, in the page's words where the API's are written for a program. */
function toldOfCancel(error: unknown, { executor }: RunDetail, sent: RunPress | undefined) {
    if (!(error instanceof ApiError) || error.code !== 'run.invalid_transition') return error
    // A run whose status allows a cancellation is refused one for its send alone.
    const { status } = (error.body.run ?? {}) as { status?: RunStatus }
    if (!status || !cancellable({ status })) return error
    if (sent?.kind === 'cancel' && sent.confirmMayStillBeRunning)
        return { message: 'Grant may still be sending this run. Cancel it again in a moment.' }

    return {
        message: `Grant may have sent this run to ${providerOf(executor)} meanwhile, and cannot tell whether it started. Check there, and stop it if it must not go on. Then cancel again with the box ticked.`
    }
}

type CancelProps = DecideProps & {
    /** The person asked for the form, and has not put it away. */
    asked: boolean
    open: boolean
    onClose: () => void
    roles: ProjectAccess | undefined
    /** Its send may still be on its way. */
    inFlight: boolean
}

/** The press that cancels, asked for in the head. It stays mounted, to say what came of it. */
export function Cancel({ run, organization, asked, open, onClose, roles, inFlight }: CancelProps) {
    const press = usePress(run, organization, { onDone: onClose })
    const [comment, setComment] = useState('')
    const [confirmed, setConfirmed] = useState(false)
    // Put away, what was ticked and a failure already shown go with it: neither is to be sent later. What
    // comes of a press still on its way is said.
    const { isError, reset } = press
    const wasAsked = useRef(asked)
    useEffect(() => {
        const putAway = wasAsked.current && !asked
        wasAsked.current = asked
        if (!putAway) return
        setConfirmed(false)
        if (isError) reset()
    }, [asked, isError, reset])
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
                    {organization.stopped && <p id="held">{STOPPED}</p>}
                    <div className="press__buttons">
                        <Button onClick={onClose}>Keep it</Button>
                        <Button
                            type="submit"
                            variant="danger-main"
                            busy={press.isPending}
                            disabled={organization.stopped || (unsure && !confirmed)}
                            aria-describedby={
                                organization.stopped ? 'held' : unsure && inFlight ? 'in-flight' : undefined
                            }
                        >
                            {withdraw ? 'Withdraw request' : 'Cancel run'}
                        </Button>
                    </div>
                </form>
            )}
            <Outcome
                press={press}
                organization={organization}
                mayResend={asked}
                words={(error) => toldOfCancel(error, run, press.variables?.sent)}
            />
        </div>
    )
}
