// SPDX-License-Identifier: Apache-2.0
// Where the draft stands, above every page of the builder (04 §3.2): saved or not, what waits or stands in
// the way, what was written over, what the checks say, and the way to publishing.

import { type ConfigIssue, diffConfig } from '@grantgate/config-model'
import { Note, Stamp, Button as UiButton } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { useMemo } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import type { ConfigCheck, PublishedConfig } from '../api.ts'
import type { Conflict } from '../draft-merge.ts'
import { refusedTargets, saidOfDraft } from '../draft-refusal.ts'
import type { DraftState } from '../draft-saver.ts'
import { whyText } from '../error-text.ts'
import { HelpButton } from '../help-button.tsx'
import { currentLocale } from '../i18n.ts'
import { ErrorNote, Issues } from '../ui.tsx'

/** The words of what became of a change that met someone else's. */
const MET_KEY = {
    changed: { said: 'draft.conflictChanged', other: 'draft.useTheirs' },
    'they-removed': { said: 'draft.conflictTheyRemoved', other: 'draft.removeIt' },
    'we-removed': { said: 'draft.conflictWeRemoved', other: 'draft.bringItBack' },
    order: { said: 'draft.conflictOrder', other: 'draft.useTheirs' },
    gone: { said: 'draft.conflictGone', other: 'draft.putItBack' }
} as const
const TYPED_KEY = { said: 'draft.typed', other: 'draft.useTyped' } as const
const keyFor = ({ path }: Conflict) =>
    path.map((step) => (typeof step === 'string' ? step : step.key)).join('/')

/** What went wrong and, where the server said, what to do about it. */
export function why(error: unknown) {
    return whyText(saidOfDraft(error))
}

/** Why a builder page says something is not in the draft yet. */
export type UnfinishedWord =
    | 'draft.unfinishedChanged'
    | 'draft.unfinishedLong'
    | 'draft.unfinishedNot'
    | 'draft.unfinishedPattern'

export interface DraftBarProps {
    project: string
    state: DraftState
    /** Why something on the page is not in the draft. */
    unfinished: UnfinishedWord | undefined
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
    const { t } = useTranslation('build')
    const { state, canConfigure, error } = props
    const { held, conflicts, stored, unsaved } = state
    const nothing = !held && !stored.draft && !unsaved && !props.unfinished

    if (!canConfigure) {
        return (
            <div className="draftbar" role="status">
                <span>
                    {t('draft.viewOnly')}
                    {unsaved && t('draft.viewOnlyUnsaved')}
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
            <ErrorNote error={saidOfDraft(error)} />
            <Issues title={t('draft.toFixTitle')} issues={refusedTargets(state.error)} />
            {conflicts.map((conflict) => (
                <Met key={keyFor(conflict)} conflict={conflict} {...props} />
            ))}
            {!held && <Checks check={props.check} local={props.local} />}
        </>
    )
}

function Standing(props: DraftBarProps) {
    const { t } = useTranslation('build')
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
                <span className="draftbar__said">
                    <span role="status">
                        {t('draft.waitingApproval')}
                        {unsaved && t('draft.waitingUnsaved')}
                    </span>
                    <HelpButton
                        topic="revision.approval"
                        name={t('config.waitingHeading', { ns: 'settings' })}
                    />
                </span>
                <span className="draftbar__do">
                    {unsaved && (
                        <UiButton variant="quiet" disabled={off} onClick={props.onDrop}>
                            {t('draft.dropMine')}
                        </UiButton>
                    )}
                    <Link to="/projects/$project" params={{ project }} className="underline">
                        {t('draft.reviewIt')}
                    </Link>
                </span>
            </>
        )
    }
    if (held === 'discarded') {
        return (
            <>
                <span role="alert">{t('draft.discarded')}</span>
                <span className="draftbar__do">
                    <UiButton variant="quiet" disabled={off} onClick={props.onDrop}>
                        {t('draft.dropThem')}
                    </UiButton>
                    <UiButton variant="main" disabled={off} onClick={props.onReopen}>
                        {t('draft.saveNew')}
                    </UiButton>
                </span>
            </>
        )
    }
    if (held === 'forbidden') {
        return (
            <>
                <span role="alert">{t('draft.forbidden')}</span>
                <span className="draftbar__do">
                    <UiButton disabled={off} onClick={props.onRetry}>
                        {t('draft.retry')}
                    </UiButton>
                </span>
            </>
        )
    }

    return (
        <>
            {stored.draft && (
                <Stamp tone="quiet" glyph="queue">
                    {t('draft.draftOfRevision', { number: (published?.number ?? 0) + 1 })}
                </Stamp>
            )}
            <span className="draftbar__said">
                <span role="status">
                    {status === 'failed' ? (
                        <>
                            {t('draft.saveFailed', { why: why(state.error) })}{' '}
                            {state.retrying ? t('draft.retrying') : t('draft.changeOrRetry')}
                        </>
                    ) : status !== 'saved' ? (
                        t('draft.saving')
                    ) : props.unfinished ? (
                        t('draft.notSaved', { why: t(props.unfinished) })
                    ) : (
                        <>
                            {published
                                ? t('draft.unpublishedChange', { count: changes })
                                : t('draft.nothingPublished')}
                            {state.savedAt !== null &&
                                t('draft.savedAt', {
                                    time: new Date(state.savedAt).toLocaleTimeString(currentLocale(), {
                                        hour: '2-digit',
                                        minute: '2-digit',
                                        hourCycle: 'h23'
                                    })
                                })}
                        </>
                    )}
                </span>
                <HelpButton topic="revision.draft" name={t('config.draftHeading', { ns: 'settings' })} />
            </span>
            <span className="draftbar__do">
                {status === 'failed' && (
                    <UiButton disabled={stopped} onClick={props.onRetry}>
                        {t('draft.retry')}
                    </UiButton>
                )}
                <UiButton
                    variant="quiet"
                    disabled={off || (!stored.draft && !unsaved && !props.unfinished)}
                    onClick={props.onDiscard}
                >
                    {t('draft.discard')}
                </UiButton>
                <UiButton disabled={off || (!stored.draft && !unsaved)} onClick={props.onCheck}>
                    {t('draft.check')}
                </UiButton>
                <UiButton
                    variant="main"
                    // What is on the screen would not be in what is published.
                    disabled={off || props.unfinished !== undefined || (!stored.draft && !unsaved)}
                    onClick={props.onReview}
                >
                    {t('draft.reviewPublish')}
                </UiButton>
            </span>
        </>
    )
}

function Met({ conflict, onTake, onDismiss, canConfigure, busy }: DraftBarProps & { conflict: Conflict }) {
    const { t } = useTranslation('build')
    const { said, other } = conflict.typed ? TYPED_KEY : MET_KEY[conflict.kind]

    return (
        <Note
            tone="care"
            title={<Trans i18nKey={said} ns="build" values={{ name: <code>{conflict.name}</code> }} />}
            actions={
                <>
                    {conflict.other && canConfigure && (
                        <UiButton size="s" disabled={busy} onClick={() => onTake(conflict)}>
                            {t(other)}
                        </UiButton>
                    )}
                    <UiButton size="s" variant="quiet" onClick={() => onDismiss(conflict)}>
                        {t('draft.dismiss')}
                    </UiButton>
                </>
            }
        />
    )
}

/** Which check spoke, and what it found. The browser's cannot say that all is well. */
function Checks({ check, local }: { check: ConfigCheck | null; local: ConfigIssue[] }) {
    const { t } = useTranslation('build')
    const errors = check ? check.errors : local.filter((issue) => issue.severity === 'error')
    const warnings = check?.warnings ?? []

    if (!check && !errors.length) return null

    const found = [
        errors.length && t('draft.toFix', { count: errors.length }),
        warnings.length && t('draft.warning', { count: warnings.length })
    ]
        .filter(Boolean)
        .join(', ')
    const summary = check
        ? t('draft.serverCheck', { found: found || t('draft.noProblems') })
        : t('draft.browserCheck', { found })

    if (!errors.length && !warnings.length) return <p role="status">{summary}</p>

    return (
        <details>
            <summary>{summary}</summary>
            <Issues title={t('draft.toFixTitle')} issues={errors} />
            <Issues title={t('draft.warningsTitle')} issues={warnings} tone="care" />
        </details>
    )
}
