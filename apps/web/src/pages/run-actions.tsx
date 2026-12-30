// SPDX-License-Identifier: Apache-2.0
// What a person can do about a run on its page (05 §7): approve or reject it while it waits, and cancel it
// before it is sent. Only what the run's answer and the person's roles allow is offered; the server decides,
// and the run is read again after every press.

import { CANCELLABLE_RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, apiFor, pastClockSkew, type RunBlocked, type RunDetail, type RunPress } from '../api.ts'
import { i18n } from '../i18n.ts'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { type ProjectAccess, useProjectPermissions } from '../project-access.ts'
import { AccessNote } from '../project-access-note.tsx'
import { sentenceThen } from '../said.tsx'
import { runStatusWord } from '../status.tsx'
import { ErrorNote, useShown } from '../ui.tsx'
import { providerOf } from './run-story.ts'
import { nameOf } from './run-who.tsx'
import { timeText } from './shown.ts'

/** The longest comment the server keeps. */
const MAX_COMMENT = 2000

/** Said where nothing can be sent any more. */
export const stoppedWord = () => i18n.getFixedT(null, 'operate')('runs.stopped')

export function recorded(sent: RunPress, step = i18n.getFixedT(null, 'operate')('runs.aStep')) {
    const t = i18n.getFixedT(null, 'operate')

    if (sent.kind === 'approve') return t('runs.recordedApproval')
    if (sent.kind === 'reject') return t('runs.recordedReject')
    if (sent.kind === 'cancel') return t('runs.recordedCancel')
    if (sent.kind === 'finish')
        return t('runs.recordedFinish', { status: runStatusWord(sent.status).toLowerCase() })

    return t(sent.checked ? 'runs.recordedTicked' : 'runs.recordedUnticked', { step })
}

export const STEP_UP = 'auth.step_up_required'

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

export const cancellable = ({ status }: Pick<RunDetail, 'status'>) =>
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
    const { t } = useTranslation('operate')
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
                        {t('runs.sendAgain')}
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
function why(blocked: RunBlocked): ReactNode {
    const { code, decision, freezeReason, freezeEndsAt } = blocked
    const t = i18n.getFixedT(null, 'operate')

    if (code === 'approval.duplicate')
        return t(decision === 'rejected' ? 'runs.alreadyDecidedRejected' : 'runs.alreadyDecidedApproved')
    if (code === 'auth.forbidden') return t('runs.onlyApprover')
    if (code === 'approval.self_approval') return t('runs.selfApproval')
    if (code === 'approval.not_eligible') return t('runs.notEligible')
    if (code === 'auth.passkey_required')
        return (
            <>
                {t('runs.passkeyNeeded')}{' '}
                <a href="/account/passkeys" target="_blank" rel="noopener" className="underline">
                    {t('runs.addPasskey')}
                </a>
                {t('runs.readAgainAfterPasskey')}
            </>
        )

    return sentenceThen(
        blocked,
        // A freeze's reason is as its writer put it.
        freezeReason?.replace(/([^.!?…])$/, '$1.'),
        freezeEndsAt && t('runs.endsAt', { time: timeText(freezeEndsAt) })
    )
}

/** Who the configuration lets approve: roles, and how many people it names, never who. */
function approversText({ roles, named }: { roles: string[]; named: number }) {
    const t = i18n.getFixedT(null, 'operate')
    const roleText =
        roles.length > 0
            ? t('runs.role', { roles: roles.map((role) => role.replaceAll('_', ' ')).join(' or ') })
            : undefined
    const namedText = named > 0 ? t('runs.namedPeople', { count: named }) : undefined
    const who =
        roleText && namedText
            ? t('runs.approversBoth', { roles: roleText, named: namedText })
            : (roleText ?? namedText)

    return who ? t('runs.approversPrefix', { who }) : undefined
}

type DecideProps = { run: RunDetail; organization: PinnedOrganization }

/**
 * Approve or reject, while the run waits. It stays mounted, to say what came of a press. `openReject`: the
 * page was opened to reject, so the form that asks why is opened once it may be.
 */
export function Decide({ run, organization, openReject = false }: DecideProps & { openReject?: boolean }) {
    const { t } = useTranslation('operate')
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
    const [toOpen, setToOpen] = useState(openReject)
    if (toOpen && mine) {
        if (mayReject && !decided) setRejecting(true)
        // Without a passkey it may open later, once one is added; any other answer is the answer.
        if (rejectBlocked?.code !== 'auth.passkey_required') setToOpen(false)
    }
    const reasons = held ? stoppedWord() : blocked && !stepUp ? why(blocked) : undefined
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
                        {t('runs.decision')}
                    </h2>
                    {approvers && <p className="text-ink-soft">{approvers}</p>}
                    {reasons && <p id="why">{reasons}</p>}
                    {alsoWhy && <p id="why-reject">{why(alsoWhy)}</p>}
                    {!held && !decided && (stepUp || rejectStepUp) && <p>{t('runs.passkeyWhenPress')}</p>}
                    {!decided && !rejecting && (
                        <>
                            {(mine.canApprove || stepUp) && (
                                <label className="control">
                                    <span className="label">
                                        {t('runs.comment')}{' '}
                                        <span className="text-ink-soft">{t('runs.optional')}</span>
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
                                    {t('runs.rejectOpen')}
                                </button>
                                <Button
                                    variant="main"
                                    busy={busy}
                                    disabled={held || !(mine.canApprove || stepUp)}
                                    aria-describedby={reasons ? 'why' : undefined}
                                    onClick={approve}
                                >
                                    {have + 1 >= approval.required
                                        ? t('runs.approveAndRun')
                                        : t('runs.approveCount', {
                                              count: have + 1,
                                              required: approval.required
                                          })}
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
                                    {t('runs.whyNot')}{' '}
                                    <span className="text-ink-soft">
                                        {t('runs.canRead', { name: nameOf(run.requester) })}
                                    </span>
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
                                <Button onClick={() => setRejecting(false)}>{t('runs.cancel')}</Button>
                                <Button
                                    type="submit"
                                    variant="danger-main"
                                    busy={busy}
                                    disabled={held || !reason.trim()}
                                    aria-describedby={held ? 'why' : undefined}
                                >
                                    {t('runs.reject')}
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
        return { message: i18n.getFixedT(null, 'operate')('runs.cancelNotYet') }

    return {
        message: i18n.getFixedT(null, 'operate')('runs.cancelMayHaveSent', { provider: providerOf(executor) })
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
    /** Opened by the page's address: the line that says where the person is keeps the focus. */
    arrived?: boolean
}

/** The press that cancels, asked for in the head. It stays mounted, to say what came of it. */
export function Cancel(props: CancelProps) {
    const { run, organization, asked, open, onClose, roles, inFlight, arrived } = props
    const { t } = useTranslation('operate')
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
        if (open && !arrived) heading.current?.focus()
    }, [open, arrived])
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
            {roles && <AccessNote access={roles} unknown={t('runs.cancelUnknown')} />}
            {open && (
                <form
                    aria-labelledby="cancel"
                    onSubmit={submit}
                    onKeyDown={(event) => event.key === 'Escape' && onClose()}
                >
                    <h2 className="h" id="cancel" ref={heading} tabIndex={-1}>
                        {withdraw
                            ? t('runs.withdrawThis')
                            : t('runs.cancelRunQuestion', { number: run.number })}
                    </h2>
                    {unsure ? (
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={confirmed}
                                onChange={(event) => setConfirmed(event.target.checked)}
                            />
                            <span>{t('runs.mayRunProvider', { provider: providerOf(run.executor) })}</span>
                        </label>
                    ) : (
                        <p>{t('runs.notSentNothing')}</p>
                    )}
                    <label className="control">
                        <span className="label">
                            {t('runs.comment')} <span className="text-ink-soft">{t('runs.optional')}</span>
                        </span>
                        <input
                            className="input"
                            value={comment}
                            maxLength={MAX_COMMENT}
                            onChange={(event) => setComment(event.target.value)}
                        />
                    </label>
                    {/* By this browser's clock, so a word only: the server judges whether it is too soon. */}
                    {unsure && inFlight && <p id="in-flight">{t('runs.mayStillSending')}</p>}
                    {organization.stopped && <p id="held">{t('runs.stopped')}</p>}
                    <div className="press__buttons">
                        <Button onClick={onClose}>{t('runs.keepIt')}</Button>
                        <Button
                            type="submit"
                            variant="danger-main"
                            busy={press.isPending}
                            disabled={organization.stopped || (unsure && !confirmed)}
                            aria-describedby={
                                organization.stopped ? 'held' : unsure && inFlight ? 'in-flight' : undefined
                            }
                        >
                            {withdraw ? t('runs.withdraw') : t('runs.cancelRunButton')}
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
