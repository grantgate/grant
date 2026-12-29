// SPDX-License-Identifier: Apache-2.0
// What happens in chat when there is more to say after a card was posted (.plan/08 §11): its message is
// edited, or another is posted. Chosen on a card of the project's own, and said for the message it is of.

import { WarnIcon } from '@grantgate/ui'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { PostedEvent } from '../card-facts.ts'
import { keyOf } from '../draft-document.ts'
import type { DraftWord } from '../draft-saver.ts'
import { asWritten, textOf } from '../environment-facts.ts'
import { HelpBox } from '../help-button.tsx'
import { useBuilder } from './configure.tsx'

const MODES = { in_place: 'cards.modeEdit', thread: 'cards.modeThread', new: 'cards.modeNew' } as const
type Mode = keyof typeof MODES

/** What the chosen way comes to, by the message. */
function saysOf(event: PostedEvent, mode: Mode) {
    // A card that asks is brought up to date by edits alone: nothing else is ever posted for it.
    if (event === 'run.awaiting_approval') return mode === 'in_place' ? 'cards.askEdited' : 'cards.askLeft'
    if (event.startsWith('run.')) return mode === 'in_place' ? 'cards.runEdited' : 'cards.runEach'

    return mode === 'in_place' ? 'cards.releaseEdited' : 'cards.releaseEach'
}

export function CardMode({
    card,
    event,
    channel
}: {
    /** The card of the project that is shown, or undefined where Grant's own is. */
    card: Record<string, unknown> | undefined
    event: PostedEvent
    /** The channel the preview is of. */
    channel: Record<string, unknown> | undefined
}) {
    const { t } = useTranslation('build')
    const { edit, canEdit } = useBuilder()
    const [refused, setRefused] = useState<DraftWord>()
    const id = useId()
    // Unwritten, it is the first.
    const written = card?.updateMode === undefined ? 'in_place' : textOf(card.updateMode)
    const mode = Object.hasOwn(MODES, written) ? (written as Mode) : undefined
    // A webhook cannot edit: the server posts in the thread in its place.
    const cannotEdit = channel?.mode === 'webhook' && mode === 'in_place'
    const says = mode && saysOf(event, cannotEdit ? 'thread' : mode)
    const choose = (next: string) =>
        setRefused(
            edit(
                ['cards', { key: keyOf(card) as string }, 'updateMode'],
                next === 'in_place' ? undefined : next,
                'choice'
            )
        )
    const told = (
        <div id={`${id}-says`} className="space-y-2">
            {cannotEdit && (
                <p className="fault fault--care">
                    <WarnIcon />
                    <span>{t('cards.webhookCannotEdit')}</span>
                </p>
            )}
            {says && <p className="help">{t(says)}</p>}
        </div>
    )

    // Grant's own is edited: there is something to say of it only where that cannot be done.
    if (!card) return cannotEdit && told

    return (
        <HelpBox topic="card.updateMode" name={t('cards.mode')}>
            <div className="control">
                <label className="label" htmlFor={id}>
                    {t('cards.mode')}
                </label>
                <select
                    id={id}
                    className="input"
                    value={written}
                    disabled={!canEdit}
                    aria-describedby={`${id}-says`}
                    onChange={(each) => choose(each.target.value)}
                >
                    {!mode && <option value={written}>{asWritten(card.updateMode)}</option>}
                    {(Object.keys(MODES) as Mode[]).map((each) => (
                        <option key={each} value={each}>
                            {t(MODES[each])}
                        </option>
                    ))}
                </select>
                {told}
                {refused && (
                    <p role="alert" className="fault">
                        <WarnIcon />
                        <span>{t(refused)}</span>
                    </p>
                )}
            </div>
        </HelpBox>
    )
}
