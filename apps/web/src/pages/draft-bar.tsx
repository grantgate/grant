// SPDX-License-Identifier: Apache-2.0
// Where the draft stands, above every page of the builder (04 §3.2): saved or not, what waits or stands in
// the way, what was written over, what the checks say, and the way to publishing.

import { type ConfigIssue, diffConfig } from '@grantgate/config-model'
import { Note, Stamp, Button as UiButton } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useMemo } from 'react'
import type { ConfigCheck, PublishedConfig } from '../api.ts'
import type { Conflict } from '../draft-merge.ts'
import type { DraftState } from '../draft-saver.ts'
import { ErrorNote, Issues } from '../ui.tsx'

/** What became of a change that met someone else's, and what taking the other way does. */
const MET: Record<Conflict['kind'], { said: (name: ReactNode) => ReactNode; other: string }> = {
    changed: { said: (name) => <>Someone else changed {name} too. Yours was kept.</>, other: 'Use theirs' },
    'they-removed': {
        said: (name) => <>Someone else removed {name}, which you had changed. Yours was kept.</>,
        other: 'Remove it'
    },
    'we-removed': {
        said: (name) => <>Someone else changed {name}, which you removed. It stays removed.</>,
        other: 'Bring it back'
    },
    order: {
        said: (name) => <>Someone else reordered {name} too. Your order was kept.</>,
        other: 'Use theirs'
    },
    gone: {
        said: (name) => <>{name} was removed by someone else, so what you typed was not saved.</>,
        other: 'Put it back'
    }
}
/** What we had typed into an item before it was removed, which the one that is back does not have. */
const TYPED = {
    said: (name: ReactNode) => <>The item is back, without what you had typed into {name}.</>,
    other: 'Use what I typed'
}
const keyFor = ({ path }: Conflict) =>
    path.map((step) => (typeof step === 'string' ? step : step.key)).join('/')

const many = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`

/** What went wrong and, where the server said, what to do about it. */
export function why(error: unknown) {
    const { message, hint } = error as { message?: string; hint?: string }

    return [message, hint].filter(Boolean).join(' ')
}

export interface DraftBarProps {
    project: string
    state: DraftState
    /** Why something on the page is not in the draft. */
    unfinished: string | undefined
    published: PublishedConfig | null
    canConfigure: boolean
    stopped: boolean
    /** The server's check of what is shown, or null where it has not made one. */
    check: ConfigCheck | null
    /** What the browser can tell by itself. */
    local: ConfigIssue[]
    busy: boolean
    error: unknown
    onRetry: () => void
    onCheck: () => void
    onDiscard: () => void
    onReview: () => void
    onReopen: () => void
    onDrop: () => void
    onTake: (conflict: Conflict) => void
    onDismiss: (conflict: Conflict) => void
}

export function DraftBar(props: DraftBarProps) {
    const { state, canConfigure, error } = props
    const { held, conflicts, stored, unsaved } = state
    const nothing = !held && !stored.draft && !unsaved && !props.unfinished

    if (!canConfigure) {
        return (
            <div className="draftbar" role="status">
                <span>
                    View only · your role can't change this project's configuration.
                    {unsaved && ' What was changed here has not been saved.'}
                </span>
            </div>
        )
    }
    if (nothing && !conflicts.length && !error) return null

    return (
        <>
            <div className="draftbar">
                <Standing {...props} />
            </div>
            <ErrorNote error={error} />
            {conflicts.map((conflict) => (
                <Met key={keyFor(conflict)} conflict={conflict} {...props} />
            ))}
            {!held && <Checks check={props.check} local={props.local} />}
        </>
    )
}

function Standing(props: DraftBarProps) {
    const { state, published, project, busy, stopped } = props
    const { held, status, stored, unsaved } = state
    const changes = useMemo(
        () => diffConfig((published?.document ?? {}) as never, state.document as never).length,
        [published, state.document]
    )
    const off = busy || stopped

    if (held === 'pending_approval') {
        return (
            <>
                <span role="status">
                    Waiting for approval · nothing can be changed until it is approved or sent back.
                    {unsaved && ' What you changed here is not saved, and is not in the revision waiting.'}
                </span>
                <span className="draftbar__do">
                    {unsaved && (
                        <UiButton variant="quiet" disabled={off} onClick={props.onDrop}>
                            Drop my changes
                        </UiButton>
                    )}
                    <Link to="/projects/$project" params={{ project }} className="underline">
                        Review it
                    </Link>
                </span>
            </>
        )
    }
    if (held === 'discarded') {
        return (
            <>
                <span role="alert">Someone discarded the draft. Your changes are still here.</span>
                <span className="draftbar__do">
                    <UiButton variant="quiet" disabled={off} onClick={props.onDrop}>
                        Drop them
                    </UiButton>
                    <UiButton variant="main" disabled={off} onClick={props.onReopen}>
                        Save them in a new draft
                    </UiButton>
                </span>
            </>
        )
    }
    if (held === 'forbidden') {
        return (
            <>
                <span role="alert">
                    Your role no longer allows changing this configuration, so your last changes are not
                    saved.
                </span>
                <span className="draftbar__do">
                    <UiButton disabled={off} onClick={props.onRetry}>
                        Retry
                    </UiButton>
                </span>
            </>
        )
    }

    return (
        <>
            {stored.draft && (
                <Stamp tone="quiet" glyph="queue">
                    Draft of revision {(published?.number ?? 0) + 1}
                </Stamp>
            )}
            <span role="status">
                {status === 'failed' ? (
                    <>
                        Couldn’t save: {why(state.error)}{' '}
                        {state.retrying ? 'Retrying…' : 'Change it, or press Retry.'}
                    </>
                ) : status !== 'saved' ? (
                    'Saving…'
                ) : props.unfinished ? (
                    `Not saved: ${props.unfinished}.`
                ) : (
                    <>
                        {published ? many(changes, 'unpublished change') : 'Nothing is published yet'}
                        {state.savedAt !== null &&
                            `, saved at ${new Date(state.savedAt).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit'
                            })}`}
                    </>
                )}
            </span>
            <span className="draftbar__do">
                {status === 'failed' && (
                    <UiButton disabled={stopped} onClick={props.onRetry}>
                        Retry
                    </UiButton>
                )}
                <UiButton
                    variant="quiet"
                    disabled={off || (!stored.draft && !unsaved && !props.unfinished)}
                    onClick={props.onDiscard}
                >
                    Discard
                </UiButton>
                <UiButton disabled={off || (!stored.draft && !unsaved)} onClick={props.onCheck}>
                    Check
                </UiButton>
                <UiButton
                    variant="main"
                    // What is on the screen would not be in what is published.
                    disabled={off || props.unfinished !== undefined || (!stored.draft && !unsaved)}
                    onClick={props.onReview}
                >
                    Review and publish
                </UiButton>
            </span>
        </>
    )
}

function Met({ conflict, onTake, onDismiss, canConfigure, busy }: DraftBarProps & { conflict: Conflict }) {
    const { said, other } = conflict.typed ? TYPED : MET[conflict.kind]

    return (
        <Note
            tone="care"
            title={said(<code>{conflict.name}</code>)}
            actions={
                <>
                    {conflict.other && canConfigure && (
                        <UiButton size="s" disabled={busy} onClick={() => onTake(conflict)}>
                            {other}
                        </UiButton>
                    )}
                    <UiButton size="s" variant="quiet" onClick={() => onDismiss(conflict)}>
                        Dismiss
                    </UiButton>
                </>
            }
        />
    )
}

/** Which check spoke, and what it found. The browser's cannot say that all is well. */
function Checks({ check, local }: { check: ConfigCheck | null; local: ConfigIssue[] }) {
    const errors = check ? check.errors : local.filter((issue) => issue.severity === 'error')
    const warnings = check?.warnings ?? []

    if (!check && !errors.length) return null

    const found = [
        errors.length && `${errors.length} to fix`,
        warnings.length && many(warnings.length, 'warning')
    ]
        .filter(Boolean)
        .join(', ')
    const summary = check
        ? `Server check: ${found || 'no problems'}.`
        : `${found}, found in this browser. Conditions and connector settings are checked by the server: press Check.`

    if (!errors.length && !warnings.length) return <p role="status">{summary}</p>

    return (
        <details>
            <summary>{summary}</summary>
            <Issues title="To fix" issues={errors} />
            <Issues title="Warnings" issues={warnings} tone="care" />
        </details>
    )
}
