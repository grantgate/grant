// SPDX-License-Identifier: Apache-2.0
// "Try it" (04 §13.2): where an event picked by hand would go by the draft as it is now, as the server reads
// the routes. Nothing is posted.

import { Button, Note } from '@grantgate/ui'
import { useMutation } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { actionsOf, environmentsOf, releaseTypesOf, strings } from '../action-facts.ts'
import { ApiError, type RouteTest, type TriedEvent } from '../api.ts'
import { joinNames } from '../builder-words.ts'
import { channelItems, reachOf, routeName } from '../channel-facts.ts'
import { isItemList, member } from '../draft-document.ts'
import { textOf } from '../environment-facts.ts'
import { HelpButton } from '../help-button.tsx'
import { EVENT_STATUSES, routeItems } from '../route-words.ts'
import { eventWord, statusWord } from '../rule-words.ts'
import { Finding } from '../said.tsx'
import { ErrorNote } from '../ui.tsx'
import type { Builder } from './configure.tsx'
import { type Found, Problems } from './problems.tsx'

const RESULTS = {
    matched: 'trial.result.matched',
    not_matched: 'trial.result.notMatched',
    depends: 'trial.result.depends',
    failed: 'trial.result.failed',
    not_reached: 'trial.result.notReached',
    not_tried: 'trial.result.notTried'
} as const

/** The reasons a card cannot get to a channel at all. */
const CUT_OFF = ['unsent', 'none', 'gone', 'off', 'not_allowed', 'other']

/** What tells whether a channel gets a card at all. */
export interface Senders {
    connections: Parameters<typeof reachOf>[1] | undefined
    senders: Parameters<typeof reachOf>[2] | undefined
}

/** The one picked, or the first where that one is gone or none was picked. */
const among = (options: readonly { id: string }[], picked: string) =>
    options.some((each) => each.id === picked) ? picked : (options[0]?.id ?? '')

export function RouteTrial({ builder, known }: { builder: Builder; known: Senders }) {
    const { t } = useTranslation('build')
    const { project, client, document: draft } = builder
    const [picked, setPicked] = useState({
        event: 'run.finished' as TriedEvent,
        status: 'failed',
        releaseType: '',
        // Empty: an action with none. Undefined: nothing picked yet, which shows the first.
        environment: undefined as string | undefined,
        action: ''
    })
    const pick = (more: Partial<typeof picked>) => setPicked({ ...picked, ...more })
    const types = releaseTypesOf(draft).filter((each) => each.id)
    const places = environmentsOf(draft).filter((each) => each.id)
    const { event } = picked
    const onRun = event.startsWith('run.')
    const statuses: readonly string[] = EVENT_STATUSES[event]
    const status = statuses.includes(picked.status) ? picked.status : (statuses[0] as string)
    const releaseType = among(types, picked.releaseType)
    const environment = picked.environment === '' ? '' : among(places, picked.environment ?? '')
    // Only those that run for what is picked: with no environment, those that have none.
    const actions = actionsOf(draft).flatMap((each) => {
        const id = textOf(each.id)
        const where = member(each, 'availability')
        const places = strings(member(where, 'environments'))
        const runs =
            strings(member(where, 'releaseTypes')).includes(releaseType) &&
            (environment ? places.includes(environment) : places.length === 0)

        return id && runs ? [{ id, name: textOf(each.label) || id }] : []
    })
    const action = actions.some((each) => each.id === picked.action) ? picked.action : ''
    const asked = {
        event,
        releaseType,
        ...(statuses.length > 1 && { status }),
        ...(onRun && environment && { environment }),
        ...(onRun && action && { action })
    }
    const now = JSON.stringify([asked, draft])
    const trial = useMutation({
        mutationFn: (sent: { of: string; asked: typeof asked }) =>
            client.testRoutes(project, { document: draft, ...sent.asked })
    })
    const stale = trial.variables !== undefined && trial.variables.of !== now
    const select = (
        label: string,
        value: string,
        onChange: (value: string) => void,
        options: readonly { id: string; name: string }[]
    ) => (
        <label className="trial__pick">
            <span className="label">{label}</span>
            <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
                {options.map((each) => (
                    <option key={each.id} value={each.id}>
                        {each.name}
                    </option>
                ))}
            </select>
        </label>
    )

    return (
        <section className="space-y-4" aria-labelledby="trial-heading" data-help="routing.try">
            <div className="helphead">
                <h2 className="h h--l" id="trial-heading">
                    {t('trial.title')}
                </h2>
                <HelpButton topic="routing.try" name={t('trial.title')} />
            </div>
            <p className="soft">{t('trial.lede')}</p>
            {types.length === 0 ? (
                <p>{t('trial.needsType')}</p>
            ) : (
                <form
                    className="trial"
                    onSubmit={(e) => {
                        e.preventDefault()
                        if (!trial.isPending) trial.mutate({ of: now, asked })
                    }}
                >
                    {select(
                        t('trial.event'),
                        event,
                        (value) => pick({ event: value as TriedEvent }),
                        Object.keys(EVENT_STATUSES).map((id) => ({ id, name: eventWord(id, t) }))
                    )}
                    {statuses.length > 1 &&
                        select(
                            t('trial.status'),
                            status,
                            (value) => pick({ status: value }),
                            statuses.map((id) => ({ id, name: statusWord(id) }))
                        )}
                    {select(
                        t('trial.releaseType'),
                        releaseType,
                        (value) => pick({ releaseType: value }),
                        types
                    )}
                    {onRun &&
                        select(t('trial.environment'), environment, (value) => pick({ environment: value }), [
                            ...places,
                            { id: '', name: t('trial.noEnvironment') }
                        ])}
                    {onRun &&
                        select(t('trial.action'), action, (value) => pick({ action: value }), [
                            { id: '', name: t('trial.anyAction') },
                            ...actions
                        ])}
                    <Button type="submit" className="trial__go">
                        {t(trial.isPending ? 'trial.going' : 'trial.go')}
                    </Button>
                </form>
            )}
            {stale && <p className="soft">{t('trial.stale')}</p>}
            {!stale && trial.error && <Refusal document={draft} error={trial.error} />}
            <div role="status">
                {!stale && trial.data && (
                    <Answer
                        document={draft}
                        found={trial.data}
                        known={known}
                        picked={Boolean(trial.variables?.asked.action)}
                    />
                )}
            </div>
        </section>
    )
}

/** Why nothing was tried: of a draft with errors, each one with where it is. */
function Refusal({ document, error }: { document: unknown; error: unknown }) {
    const { t } = useTranslation('build')
    const listed =
        error instanceof ApiError && error.code === 'config.invalid' ? error.body.errors : undefined
    if (!Array.isArray(listed)) return <ErrorNote error={error} />
    const place = (pointer: readonly unknown[]) => {
        const [list, at, ...rest] = pointer
        const items = member(document, String(list))
        const item = isItemList(items) && typeof at === 'number' ? items[at] : undefined
        const within = rest.length ? `, \`${rest.join('.')}\`` : ''
        if (item && list === 'routing') {
            return `${t('trial.at.route', { name: routeName(document, item, t) })}${within}`
        }
        if (item && list === 'channels') {
            return `${t('trial.at.channel', { name: textOf(item.name) || textOf(item.id) })}${within}`
        }

        return `\`${pointer.join('.')}\``
    }
    const found: Found[] = listed.flatMap((each) =>
        member(each, 'severity') === 'warning'
            ? []
            : [
                  {
                      code: textOf(member(each, 'code')),
                      severity: 'error' as const,
                      lead: place(member(each, 'pointer') as unknown[]),
                      message: textOf(member(each, 'message')),
                      words: member(each, 'words') as Found['words']
                  }
              ]
    )

    return (
        <Note tone="error" title={t('trial.invalid')}>
            <Problems found={found} />
        </Note>
    )
}

function Answer({
    document,
    found,
    known,
    picked
}: {
    document: unknown
    found: RouteTest
    known: Senders
    /** An action was picked: what actions add is then what that one adds. */
    picked: boolean
}) {
    const { t } = useTranslation('build')
    const channels = channelItems(document)
    const routes = routeItems(document)
    const called = (id: string) => {
        const route = routes.find((each) => each.id === id)

        return route ? routeName(document, route, t) : id
    }
    const labelled = (id: string) => textOf(actionsOf(document).find((each) => each.id === id)?.label) || id
    const reached = found.channels.map((each) => {
        const channel = channels.find((item) => item.id === each.id)
        const reach =
            channel && known.connections && known.senders
                ? reachOf(channel, known.connections, known.senders)
                : 'unchecked'

        return { ...each, name: textOf(channel?.name) || each.id, cut: CUT_OFF.includes(reach) }
    })
    // A channel no card can get to is listed, and not counted as getting it.
    const sure = reached.filter((each) => each.sure && !each.cut).length
    const may = reached.filter((each) => !each.sure && !each.cut).length
    const why = (each: RouteTest['channels'][number]): ReactNode =>
        joinNames(
            [
                each.routes.length > 0 &&
                    t('trial.byRoutes', {
                        count: each.routes.length,
                        names: joinNames(each.routes.map(called), t)
                    }),
                each.default && t('trial.byDefault'),
                each.actions.length > 0 &&
                    t(picked ? 'trial.byAction' : 'trial.ifAction', {
                        count: each.actions.length,
                        names: joinNames(each.actions.map(labelled), t)
                    })
            ].filter((said): said is string => !!said),
            t
        )
    const has = (result: RouteTest['routes'][number]['result']) =>
        found.routes.some((route) => route.result === result)

    return (
        <div className="space-y-4">
            {has('not_tried') && <p className="fault fault--care">{t('trial.ranOut')}</p>}
            {/* A trial that ran out says so above, and claims nothing where it found no channel. */}
            {(sure + may > 0 || !has('not_tried')) && (
                <p>
                    {sure + may === 0
                        ? t('trial.nobody')
                        : [
                              sure > 0 && t('trial.gets', { count: sure }),
                              may > 0 && t('trial.may', { count: may })
                          ]
                              .filter(Boolean)
                              .join(' · ')}
                </p>
            )}
            {reached.length > 0 && (
                <ul className="trial__list">
                    {reached.map((each) => (
                        <li key={each.id}>
                            <span className="routes__name">{each.name}</span>{' '}
                            {!each.sure && <span className="chip">{t('trial.maybe')}</span>}
                            <p className="soft">{why(each)}</p>
                            {each.cut && <p className="soft">{t('trial.unreached')}</p>}
                        </li>
                    ))}
                </ul>
            )}
            {found.routes.length > 0 && (
                <>
                    <h3 className="h">{t('trial.routes')}</h3>
                    <ul className="trial__list">
                        {found.routes.map((route) => (
                            <li key={route.id}>
                                <span className="routes__name">{called(route.id)}</span>:{' '}
                                {t(RESULTS[route.result])}
                                {route.message && (
                                    <p className="soft">
                                        <Finding issue={{ message: route.message, words: route.words }} />
                                    </p>
                                )}
                            </li>
                        ))}
                    </ul>
                </>
            )}
            {has('depends') && <p className="help">{t('trial.dependsHelp')}</p>}
        </div>
    )
}
