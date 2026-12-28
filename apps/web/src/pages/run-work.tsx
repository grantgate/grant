// SPDX-License-Identifier: Apache-2.0
// A run a person finishes (05 §7): its checklist, and saying how it went. What the reader may send is the run
// answer's to say; the server judges each press again.

import { Button } from '@grantgate/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useId, useRef, useState } from 'react'
import type { RunDetail } from '../api.ts'
import type { PinnedOrganization } from '../org-gate.tsx'
import { Outcome, Refusal, recorded, STOPPED, usePress } from './run-actions.tsx'
import { Named } from './run-who.tsx'
import { timeText } from './shown.ts'

/** The longest note the server keeps. */
const MAX_NOTE = 2000

type Checklist = NonNullable<RunDetail['checklist']>

/** Who the checklist says finishes it, in words. */
function finishers({ action, checklist }: RunDetail) {
    const by = checklist?.completedBy
    if (by === 'requester') return 'whoever asked for this run'
    if (Array.isArray(by))
        return `someone with the role ${by.map((role) => role.replaceAll('_', ' ')).join(' or ')}`

    return `someone who may run ${action.label}`
}

/** Why it cannot be marked as succeeded, and what is still open to the reader. */
function whyNot(run: RunDetail, { canFinish, blocked }: NonNullable<Checklist['mine']>) {
    if (!blocked) return undefined
    if (blocked.code === 'run.checklist_incomplete')
        return 'It can be marked as succeeded once every required step is ticked.'
    // Who could. Of an action no longer published, nobody may run it, and the title says that.
    const who =
        blocked.code === 'auth.forbidden' &&
        blocked.reason !== 'ACTION_UNPUBLISHED' &&
        `It is finished by ${finishers(run)}.`
    const rest = canFinish
        ? 'You can still mark it as failed.'
        : blocked.code === 'auth.forbidden' && 'A project admin can always mark it as failed.'

    return [`${blocked.title}.`, who, rest].filter(Boolean).join(' ')
}

type StepProps = {
    item: Checklist['items'][number]
    run: RunDetail
    organization: PinnedOrganization
    canTick: boolean
    /** Success waits for it. */
    needed: boolean
    /** The id of the paragraph that says why something is shut, where there is one. */
    whyId: string | undefined
    /** When the run shown was read. */
    readAt: number
    /** What came of a tick, to be read out; nothing while one is on its way. */
    onSaid: (words: string) => void
}

/**
 * One step. Ticks are sent in turn and none is dropped: the box shows what was asked until the run has been
 * read since the answer, and goes back where it was refused.
 */
function Step({ item, run, organization, canTick, needed, whyId, readAt, onSaid }: StepProps) {
    const { id, text, ticked } = item
    const scope = `work-${run.id}`
    const queryClient = useQueryClient()
    const latest = useRef(readAt)
    latest.current = readAt
    const [answeredAt, setAnsweredAt] = useState<number>()
    const press = usePress(run, organization, {
        scope,
        onDone: (sent) => {
            setAnsweredAt(latest.current)
            // Nothing is said while a newer tick waits: its answer is the news. This one still counts.
            if (queryClient.isMutating({ predicate: ({ options }) => options.scope?.id === scope }) <= 1)
                onSaid(recorded(sent, `“${text}”`))
        }
    })
    const sent = press.variables?.sent
    const unread = press.isPending || (press.isSuccess && answeredAt === readAt)
    const checked = unread && sent?.kind === 'checklist' ? sent.checked : ticked !== null
    const shut = !canTick || organization.stopped
    const stateId = useId()
    // Beside the label, not in it: a browser may keep what the box was called while its tick was on its way.
    const state = press.isPending ? (
        'Sending…'
    ) : checked && ticked ? (
        <>
            <Named who={ticked.by} />, {timeText(ticked.at)}
        </>
    ) : null

    return (
        <li>
            <label className="check">
                <input
                    type="checkbox"
                    checked={checked}
                    disabled={shut}
                    aria-describedby={
                        [state && stateId, shut && whyId].filter(Boolean).join(' ') || undefined
                    }
                    onChange={(event) => {
                        onSaid('')
                        press.mutate({
                            sent: { kind: 'checklist', itemId: id, checked: event.target.checked }
                        })
                    }}
                />
                <span>
                    {text}
                    {needed && <span className="text-ink-soft"> (required)</span>}
                </span>
            </label>
            {state && (
                // Under the words of the step, past the box.
                <p id={stateId} className="ps-6 text-ink-soft">
                    {state}
                </p>
            )}
            <Refusal press={press} organization={organization} />
        </li>
    )
}

type WorkProps = { run: RunDetail; organization: PinnedOrganization; readAt: number }

/** It stays mounted, to say what came of a press. */
export function Work({ run, organization, readAt }: WorkProps) {
    const press = usePress(run, organization, { scope: `work-${run.id}` })
    const [note, setNote] = useState('')
    const [said, setSaid] = useState('')
    const checklist = run.checklist
    const mine = run.status === 'running' ? checklist?.mine : null
    const items = checklist?.items ?? []
    const { stopped } = organization
    // Shut once it is recorded too: the run read before that may still offer the buttons.
    const done = stopped || press.isSuccess
    const why = mine && (stopped ? STOPPED : whyNot(run, mine))
    const whyId = why ? 'why-not' : undefined
    const finish = (status: 'succeeded' | 'failed') =>
        press.mutate({ sent: { kind: 'finish', status, ...(note.trim() && { note: note.trim() }) } })

    return (
        <div className="decide">
            {checklist && (items.length > 0 || checklist.instructions || mine) && (
                <section aria-labelledby="work">
                    <h2 className="h" id="work">
                        Done by hand
                    </h2>
                    {checklist.instructions && (
                        <p className="whitespace-pre-wrap">{checklist.instructions}</p>
                    )}
                    {items.length > 0 && (
                        <ul aria-label="Checklist">
                            {items.map((item) => (
                                <Step
                                    key={item.id}
                                    item={item}
                                    run={run}
                                    organization={organization}
                                    canTick={mine?.canTick === true && !press.isSuccess}
                                    needed={item.required && checklist.requireAllRequired}
                                    whyId={whyId}
                                    readAt={readAt}
                                    onSaid={setSaid}
                                />
                            ))}
                        </ul>
                    )}
                    {mine?.canFinish && (
                        <label className="control">
                            <span className="label">
                                Note <span className="text-ink-soft">optional</span>
                            </span>
                            <input
                                className="input"
                                value={note}
                                maxLength={MAX_NOTE}
                                onChange={(event) => setNote(event.target.value)}
                            />
                        </label>
                    )}
                    {why && <p id={whyId}>{why}</p>}
                    {mine && (
                        <div className="press__buttons">
                            <Button
                                busy={press.isPending}
                                disabled={done || !mine.canFinish}
                                aria-describedby={stopped || !mine.canFinish ? whyId : undefined}
                                onClick={() => finish('failed')}
                            >
                                Mark as failed
                            </Button>
                            <Button
                                variant="main"
                                busy={press.isPending}
                                disabled={done || !mine.canSucceed}
                                aria-describedby={whyId}
                                onClick={() => finish('succeeded')}
                            >
                                Mark as succeeded
                            </Button>
                        </div>
                    )}
                </section>
            )}
            <p role="status">{mine && !press.isSuccess && said}</p>
            <Outcome press={press} organization={organization} />
        </div>
    )
}
