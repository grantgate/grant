// SPDX-License-Identifier: Apache-2.0
// One route being changed (04 §13.2), under its sentence: when it takes an event, where it sends it, and
// whether it is the last one read.

import { Button } from '@grantgate/ui'
import { useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { strings } from '../action-facts.ts'
import { channelItems } from '../channel-facts.ts'
import { keyOf, member, type Step } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { asWritten, type Item, textOf } from '../environment-facts.ts'
import { HelpBox } from '../help-button.tsx'
import { Choices } from './choices.tsx'
import type { Builder } from './configure.tsx'
import { Labelled } from './labelled.tsx'
import { When } from './when.tsx'

export function RouteEditor({
    builder,
    route,
    onHold,
    onDone
}: {
    builder: Builder
    route: Item
    /** Told while rows are not finished, which closing it or opening another would drop. */
    onHold: (holding: boolean) => void
    onDone: () => void
}) {
    const { t } = useTranslation('build')
    const { project, document: draft, published, canEdit, edit, issues } = builder
    const [unfinished, setUnfinished] = useState(false)
    const note = useId()
    const onUnfinished = useCallback((yes: boolean) => setUnfinished(yes), [])
    useEffect(() => {
        onHold(unfinished)
        return () => onHold(false)
    }, [unfinished, onHold])
    const at: Step[] = ['routing', { key: keyOf(route) as string }]
    const found = (field: string) => issuesAt(issues, [...at, field])
    const put = (field: string, value: unknown, how: 'typing' | 'choice' = 'choice') =>
        edit([...at, field], value, how)
    // Left out, a route does not stop: an off switch writes that only where what is published writes it.
    const before = member(published, 'routing')
    const was = Array.isArray(before) ? before.find((each) => member(each, 'id') === route.id) : undefined
    const unstopped = member(was, 'stop') === undefined ? undefined : false
    const channels = channelItems(draft).flatMap((each) => {
        const id = textOf(each.id)

        return id ? [{ id, name: textOf(each.name) || id }] : []
    })

    return (
        <div className="routes__editor">
            <Labelled label={t('routes.edit.name')} help={t('routes.edit.nameHelp')} found={found('name')}>
                {(tied) => (
                    <input
                        {...tied}
                        className="input"
                        maxLength={60}
                        // biome-ignore lint/a11y/noAutofocus: opened by a press, to be written in
                        autoFocus
                        disabled={!canEdit}
                        value={asWritten(route.name)}
                        onChange={(event) => put('name', event.target.value || undefined, 'typing')}
                    />
                )}
            </Labelled>
            {route.when !== undefined && typeof route.when !== 'string' ? (
                <p className="soft">{t('routes.edit.unwritable')}</p>
            ) : (
                <When
                    project={project}
                    when={textOf(route.when)}
                    document={draft}
                    scope="event"
                    help="routing.when"
                    problems={found('when')}
                    disabled={!canEdit}
                    onWrite={(when, made) => put('when', when, made)}
                    onUnfinished={onUnfinished}
                />
            )}
            <Choices
                legend={t('routes.edit.to')}
                options={channels}
                chosen={strings(route.channels)}
                found={found('channels')}
                disabled={!canEdit}
                onChoose={(chosen) => put('channels', chosen)}
            />
            <HelpBox topic="routing.stop" name={t('routes.edit.stop')}>
                <label className="check">
                    <input
                        type="checkbox"
                        checked={route.stop === true}
                        disabled={!canEdit}
                        onChange={(event) => put('stop', event.target.checked ? true : unstopped)}
                    />
                    {t('routes.edit.stop')}
                </label>
                <p className="help">{t('routes.edit.stopHelp')}</p>
            </HelpBox>
            <p>
                <Button
                    size="s"
                    disabled={unfinished}
                    aria-describedby={unfinished ? note : undefined}
                    onClick={onDone}
                >
                    {t('routes.edit.done')}
                </Button>
            </p>
            {unfinished && (
                <p className="help" id={note}>
                    {t('routes.edit.unfinished')}
                </p>
            )}
        </div>
    )
}
