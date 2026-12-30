// SPDX-License-Identifier: Apache-2.0
// Notify (04 §10.11): the channels told of each event of a run of the action, besides those the project's
// routing gives it.

import { canonicalJson } from '@grantgate/config-model'
import { Link } from '@tanstack/react-router'
import { useId, useRef } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { actionsOf } from '../action-facts.ts'
import { isItemList, member, type Step } from '../draft-document.ts'
import { isEntry, RUN_EVENTS, type RunEvent, toldBy, withTick } from '../notify-entries.ts'
import type { SectionForm } from './action-basics.tsx'
import { Unreadable } from './action-guards.tsx'
import { useBuilder } from './configure.tsx'
import { messageIds, Problems } from './problems.tsx'

const WHEN = {
    'run.awaiting_approval': 'notify.needsApproval',
    'run.started': 'notify.starts',
    'run.finished': 'notify.ends'
} as const satisfies Record<RunEvent, string>

export const saidByNotify = (path: readonly Step[]) => path[0] === 'notify'

/** Whether two lists tell the same, and hold the same that cannot be shown. */
const same = (one: readonly unknown[], other: readonly unknown[]) => {
    const told = (list: readonly unknown[]) => canonicalJson([...toldBy(list)].sort())
    const odd = (list: readonly unknown[]) => canonicalJson(list.filter((each) => !isEntry(each)))

    return told(one) === told(other) && odd(one) === odd(other)
}

/** What a written value holds, with no item key among it: a list keyed anew is the same. */
const content = (value: unknown) => (value === undefined ? undefined : canonicalJson(value))

export function NotifySection({ action, document, published, canEdit, found, put }: SectionForm) {
    const { t } = useTranslation('build')
    const { project, drops } = useBuilder()
    const tie = useId()
    const written = action.notify
    // Channels the project has not, unticked here: their rows stay, with the keyboard in them.
    const unticked = useRef(new Set<string>())
    // What the last tick wrote, or else what the draft held: a draft changed otherwise starts its rows over.
    const last = useRef({ drops, written: content(written) })
    if (last.current.drops !== drops || last.current.written !== content(written)) {
        unticked.current.clear()
        last.current = { drops, written: content(written) }
    }
    const problems = found(['notify'])
    if (written !== undefined && !Array.isArray(written)) {
        return <Unreadable what={t('notify.unreadable')} found={problems} />
    }
    const channels = member(document, 'channels')
    if (channels !== undefined && !isItemList(channels)) {
        return <Unreadable what={t('notify.unreadableChannels')} many found={problems} />
    }

    const notify: readonly unknown[] = written ?? []
    const was = member(
        actionsOf(published).find((each) => each.id === action.id),
        'notify'
    )
    const live: readonly unknown[] = Array.isArray(was) ? was : []
    const told = toldBy(notify)
    // By id, as entries name them: one of two that a merge may leave with one id. A name is for reading only,
    // and two channels of one name are told apart by their ids.
    const known = (channels ?? []).flatMap(({ id, name }) =>
        typeof id === 'string' && id ? [{ id, name: typeof name === 'string' && name ? name : id }] : []
    )
    const shared = (name: string) => known.filter((each) => each.name === name).length > 1
    const rows = new Map(known.map(({ id, name }) => [id, shared(name) ? `${name} (${id})` : name]))
    // One the project has not is shown, to be unticked, and to be ticked again. By id, so that none moves.
    const named = notify.filter(isEntry).flatMap((each) => each.channels)
    for (const id of [...named, ...unticked.current].sort()) {
        if (!rows.has(id)) rows.set(id, t('actions.missing', { id }))
    }
    const tick = (event: RunEvent, channel: string, on: boolean) => {
        const next = withTick(notify, event, channel, on)
        if (!on && !known.some((each) => each.id === channel)) unticked.current.add(channel)
        // What tells as the published one does is written as that is: a tick taken back is then no change.
        const value =
            (was === undefined || Array.isArray(was)) && same(next, live)
                ? was
                : next.length
                  ? next
                  : undefined
        // The written list this tick gives, so that its new keys are not taken for a change from elsewhere.
        last.current = { drops, written: content(value) }
        put(['notify'], value, 'choice')
    }

    return (
        <fieldset
            className="actform edits"
            disabled={!canEdit}
            aria-describedby={messageIds(tie, problems).join(' ') || undefined}
        >
            {rows.size === 0 ? (
                <p className="soft">
                    {canEdit ? (
                        <Trans
                            i18nKey="notify.noChannelAdd"
                            ns="build"
                            values={{
                                what: <>{t('notify.noChannel')}</>,
                                channels: <code>channels</code>,
                                link: (
                                    <Link to="/projects/$project" params={{ project }} className="underline">
                                        {t('guards.jsonLink')}
                                    </Link>
                                )
                            }}
                        />
                    ) : (
                        t('notify.noChannelOnly')
                    )}
                </p>
            ) : (
                <>
                    <p className="help">{t('notify.helpAdd')}</p>
                    <p className="help">{t('notify.helpStarts')}</p>
                    <p className="help">{t('notify.helpEnds')}</p>
                    {/* It scrolls where the drawer leaves too little room, rather than run under it. */}
                    <div className="relative -mx-1 overflow-x-auto px-1">
                        <table className="ledger">
                            <thead>
                                <tr>
                                    <th scope="col">{t('notify.channel')}</th>
                                    {RUN_EVENTS.map((event) => (
                                        <th key={event} scope="col">
                                            {t(WHEN[event])}
                                        </th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {[...rows].map(([id, name]) => (
                                    <tr key={id}>
                                        <th scope="row">
                                            <span className="ledger__free">{name}</span>
                                        </th>
                                        {RUN_EVENTS.map((event) => (
                                            <td key={event} data-label={t(WHEN[event])}>
                                                <input
                                                    type="checkbox"
                                                    aria-label={`${name}: ${t(WHEN[event])}`}
                                                    checked={told.has(`${event} ${id}`)}
                                                    onChange={({ target }) => tick(event, id, target.checked)}
                                                />
                                            </td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </>
            )}
            {notify.some((each) => !isEntry(each)) && <Unreadable what={t('notify.unreadablePart')} />}
            {problems.length > 0 && <Problems id={tie} found={problems} />}
        </fieldset>
    )
}
