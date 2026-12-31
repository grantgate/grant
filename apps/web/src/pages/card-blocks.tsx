// SPDX-License-Identifier: Apache-2.0
// The blocks of a card of the project's own, top to bottom (04 §12.1): added, ordered, removed and written.
// What a block may hold and what is wrong with it is `card-model`'s to say. A block this page cannot show is
// kept and can be moved or removed.

import { BLOCK_KINDS, CARD_LIMITS, type CardIssue, validateCardTemplate } from '@grantgate/card-model'
import { ErrorIcon } from '@grantgate/ui'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { hasButtons, type PostedEvent } from '../card-facts.ts'
import { cardNames, entryNames } from '../card-names.ts'
import { cardRefs, type Sampled, sampleInput } from '../card-sample.ts'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt, type Located } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { HelpButton } from '../help-button.tsx'
import { BlockForm } from './card-form.tsx'
import { BlockList, type Told } from './card-list.tsx'
import { useBuilder } from './configure.tsx'

type Item = Record<string, unknown>

/**
 * What the draft's check says of the card's blocks and the page's own does not, by the places the blocks have
 * now. The server's check knows more than the page: a variable the project has none of, say.
 */
function checked(issues: readonly Located[], card: Item, own: readonly CardIssue[]): Told[] {
    const path: Path = ['cards', { key: keyOf(card) as string }, 'blocks']

    return issuesAt(issues, path).flatMap(({ at, code, message, words, severity }) => {
        let here: unknown = card
        let where = ''

        for (const step of at.slice(2)) {
            const index = !Array.isArray(here)
                ? undefined
                : typeof step === 'string'
                  ? Number(step)
                  : here.findIndex((each) => keyOf(each) === step.key)

            if (index === undefined) {
                here = member(here, step as string)
                where += where ? `.${step}` : step
            } else {
                here = (here as unknown[])[index]
                where += `[${index}]`
            }
        }

        const said = own.some((issue) => issue.code === code && issue.path === where)

        const care = severity === 'warning' ? { severity } : {}

        return said ? [] : [{ code, message, words, path: where, ...care }]
    })
}

/** Between the blocks and the card, one of which is under the other on a small screen. */
export function jumpTo(id: 'card-seen' | 'card-blocks') {
    const part = window.document.getElementById(id)
    part?.scrollIntoView?.({ block: 'start' })
    part?.focus()
}

/** Whether a block gives the card that asks its buttons to approve or reject. */
const givesDecisions = ({ type, items }: Record<string, unknown>) =>
    type === 'actions' &&
    (items === 'auto' || (isItemList(items) && items.some(({ op }) => op === 'approve' || op === 'reject')))

export function CardBlocks({
    card,
    sampled
}: {
    /** The card of the project that is shown, which this changes. */
    card: Item
    /** What its preview is drawn for, by which the names on offer are told. */
    sampled: Omit<Sampled, 'card' | 'baseUrl' | 'now' | 'release'>
}) {
    const { t } = useTranslation('build')
    const { document: draft, issues: told, edit, canEdit } = useBuilder()
    const [refused, setRefused] = useState<DraftWord>()
    const [now] = useState(() => new Date())
    const event = sampled.event as PostedEvent
    const blocks = isItemList(card.blocks) ? card.blocks : undefined
    const path: Path = ['cards', { key: keyOf(card) as string }, 'blocks']
    const change = (at: Path, value: unknown, how: 'typing' | 'choice' = 'choice') => {
        setRefused(edit(at, value, how))
    }

    if (!blocks) {
        return (
            <p role="alert" className="fault">
                <ErrorIcon />
                <span>{t('cards.blocksUnreadable')}</span>
            </p>
        )
    }

    const own = validateCardTemplate({ event, blocks }, cardRefs(draft))
    const issues = [...own, ...checked(told, card, own)]
    // What a card of this message is drawn from, by which the names on offer are told.
    const sample = sampleInput({ ...sampled, baseUrl: window.location.origin, now })
    const names = canEdit ? cardNames(sample.context) : []
    const entries = entryNames(sample.lists)
    return (
        <section aria-labelledby="card-blocks" className="space-y-4" data-help="card.blocks">
            <div className="helphead">
                <h3 className="h" id="card-blocks" tabIndex={-1}>
                    {t('cards.blocks')}
                </h3>
                <HelpButton topic="card.blocks" name={t('cards.blocks')} />
            </div>
            <button type="button" className="cardjump" onClick={() => jumpTo('card-seen')}>
                {t('cards.toSeen')}
            </button>
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            <BlockList
                blocks={blocks}
                at="blocks"
                path={path}
                // Buttons only where Grant puts some.
                kinds={BLOCK_KINDS.filter((kind) => kind !== 'actions' || hasButtons(event))}
                max={CARD_LIMITS.blocks}
                issues={issues}
                change={change}
                form={(each) => (
                    <BlockForm
                        {...each}
                        issues={issues}
                        names={names}
                        itemNames={entries}
                        ofRun={event.startsWith('run.')}
                        buttoned={hasButtons(event)}
                        status={sample.status}
                        asking={event === 'run.awaiting_approval'}
                        decides={blocks.some(givesDecisions)}
                        change={change}
                    />
                )}
            />
        </section>
    )
}
