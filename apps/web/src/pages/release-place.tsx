// SPDX-License-Identifier: Apache-2.0
// One environment of a release's action panel (05 §6): its buttons, what is to be known of each before it is
// pressed, and why one cannot be. It reads nothing and runs nothing: the panel does.

import type { RunStatus } from '@grantgate/config-model'
import { type ReactNode, useEffect, useRef } from 'react'
import type { ActionOffer, ActionPlace, Blocked } from '../api.ts'
import { Button } from '../ui.tsx'
import { DANGER_BUTTON } from './run-form.tsx'
import { timeText } from './shown.ts'

export const isDanger = (offer: ActionOffer) => offer.dangerous || offer.style === 'danger'

interface Pressing {
    place: ActionPlace
    /** Nothing can be pressed just now, whatever each action allows. */
    held: boolean
    /** The action to give the focus back to. */
    focus: string | null
    onFocused: () => void
    onPress: (offer: ActionOffer) => void
    /** Whether an earlier press of an action may have started a run that was not heard of. */
    unconfirmed?: (actionId: string) => boolean
}

export function Place({
    children,
    ...pressing
}: Pressing & {
    /** The form of a pressed action, in place of the buttons. */
    children?: ReactNode
}) {
    const { environment, blocked } = pressing.place
    const name = environment?.name ?? 'No environment'

    return (
        <section aria-label={name} className="space-y-2 rounded-md border p-3">
            <h4 className="font-semibold">
                {name}
                {environment?.protected && ' (protected)'}
            </h4>
            {blocked && (
                <p className="text-sm">
                    <strong>{blocked.title}.</strong> {blocked.detail}
                </p>
            )}
            {children ?? <Buttons {...pressing} />}
        </section>
    )
}

function Buttons({ place, held, focus, onFocused, onPress, unconfirmed }: Pressing) {
    const list = useRef<HTMLUListElement>(null)
    useEffect(() => {
        if (focus === null) return
        const item = [...(list.current?.querySelectorAll<HTMLLIElement>('li[data-action]') ?? [])].find(
            (each) => each.dataset.action === focus
        )
        const button = item?.querySelector('button')
        // A button that can no longer be pressed cannot hold the focus: its action does.
        ;(button?.disabled ? item : button)?.focus()
        onFocused()
    }, [focus, onFocused])

    // One button of an environment looks like the main one, and a dangerous one never does.
    const main = place.actions.find(
        (offer) => !offer.blocked && !isDanger(offer) && (offer.recommended || offer.style === 'primary')
    )

    return (
        <ul ref={list} className="max-w-md space-y-3">
            {place.actions.map((offer) => {
                const why = `why-${place.environment?.id ?? ''}-${offer.id}`
                const own = offer.blocked && offer.blocked.code !== 'auth.forbidden'
                const disabled = offer.blocked !== null || held
                const press = () => onPress(offer)

                return (
                    <li key={offer.id} data-action={offer.id} tabIndex={-1} className="space-y-1">
                        {offer === main ? (
                            <Button disabled={disabled} onClick={press}>
                                {offer.label}
                            </Button>
                        ) : (
                            <button
                                type="button"
                                disabled={disabled}
                                onClick={press}
                                aria-describedby={own ? why : offer.blocked ? 'actions-forbidden' : undefined}
                                className={
                                    isDanger(offer)
                                        ? DANGER_BUTTON
                                        : 'w-full rounded-md border px-4 py-2 font-medium disabled:opacity-50'
                                }
                            >
                                {offer.label}
                            </button>
                        )}
                        <Notes offer={offer} />
                        {offer.warnings.map((warning) => (
                            <p key={warning.ruleId} className="text-sm font-medium">
                                Warning: {warning.reason}
                            </p>
                        ))}
                        {own && <Why id={why} blocked={offer.blocked as Blocked} />}
                        {unconfirmed?.(offer.id) && (
                            <p className="text-sm font-medium">
                                An earlier press may have started a run. Look at the runs below before you
                                press again.
                            </p>
                        )}
                    </li>
                )
            })}
        </ul>
    )
}

/** What is to be known of an action before it is pressed. */
export function Notes({ offer }: { offer: ActionOffer }) {
    return (
        <>
            {offer.hidden && (
                <p className="text-sm">
                    Hidden from others: only people who configure the project see this action.
                </p>
            )}
            {offer.recommended && (
                <p className="text-sm">Recommended{offer.recommendReason && `: ${offer.recommendReason}`}</p>
            )}
            {offer.approvalsRequired > 0 && (
                <p className="text-sm">
                    Needs {offer.approvalsRequired} approval{offer.approvalsRequired === 1 ? '' : 's'} before
                    it runs.
                </p>
            )}
            {offer.stepUp && <p className="text-sm">Needs a passkey confirmation from the last 5 minutes.</p>}
        </>
    )
}

/** What is said of the run that stands in the way. */
const HOLDER: Record<RunStatus, string> = {
    created: 'is being set up',
    awaiting_approval: 'is waiting for approval',
    blocked: 'is on hold',
    rejected: 'was rejected',
    expired: 'has expired',
    queued: 'is waiting to be sent',
    cancelled: 'was cancelled',
    dispatch_failed: 'could not be sent',
    running: 'is running',
    succeeded: 'has succeeded',
    failed: 'has failed',
    timed_out: 'has timed out'
}

/** Why a button cannot be pressed, in words. */
export function Why({ id, blocked }: { id?: string; blocked: Blocked }) {
    const holder =
        blocked.code === 'run.lock_conflict'
            ? blocked.holder
            : blocked.code === 'run.rerun_not_allowed'
              ? blocked.blockedBy
              : null

    return (
        <div id={id} className="text-sm">
            <p>
                <strong>{blocked.title}.</strong> {blocked.detail}
            </p>
            {holder && (
                <p>
                    Run #{holder.number} {HOLDER[holder.status]}.
                </p>
            )}
            {blocked.code === 'run.rule_blocked' && (
                <ul className="list-disc pl-5">
                    {blocked.reasons.map((rule) => (
                        <li key={rule.ruleId}>{rule.reason}</li>
                    ))}
                </ul>
            )}
            {blocked.code === 'run.freeze_active' && (
                <p>
                    {blocked.freezeReason}
                    {blocked.freezeReason && blocked.freezeEndsAt && ' · '}
                    {blocked.freezeEndsAt && `Frozen until ${timeText(blocked.freezeEndsAt)}`}
                </p>
            )}
        </div>
    )
}
