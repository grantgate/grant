// SPDX-License-Identifier: Apache-2.0
// Executor (04 §10.5): what a press of the button starts, through which connection, and its settings.

import { EXECUTOR_CAPABILITIES } from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { actionsOf, capital, environmentsOf } from '../action-facts.ts'
import type { ExecutorKindView } from '../api.ts'
import { joinAnd } from '../builder-words.ts'
import { choiceHelp, choiceName, shut } from '../connection-choice.ts'
import { Dialog } from '../dialog.tsx'
import { isObject, member, type Step, strings } from '../draft-document.ts'
import { ErrorNote } from '../ui.tsx'
import type { SectionForm } from './action-basics.tsx'
import { useExecutors } from './actions.tsx'
import { useBuilder } from './configure.tsx'
import { ExecutorSettings } from './executor-settings.tsx'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'

type Item = Record<string, unknown>

interface Target {
    connection: string | undefined
    kind: string
}
/** What a kind had of the action when it was left, to have again if it is chosen again in this visit. */
interface Left {
    connection: string | undefined
    config: unknown
    mapping: unknown
    mode: unknown
}

/** Whether the rows here say a problem themselves: `path` is where it stands in the action. */
export function saidByExecutor(path: readonly Step[], _code: string, action: Item) {
    return path[0] === 'executor' && (action.executor === undefined || isObject(action.executor))
}

const capabilitiesOf = (kind: unknown) =>
    member(EXECUTOR_CAPABILITIES, String(kind)) as
        | { modes: readonly string[]; connection: boolean }
        | undefined
/** Whether `kind` takes the result mode written; of one that is not known, nothing is said. */
const takes = (kind: string, mode: unknown) =>
    mode === undefined || (capabilitiesOf(kind)?.modes.includes(String(mode)) ?? true)
/** Whether something is written there, of any shape, that clearing would lose. */
const holds = (value: unknown) =>
    value !== undefined &&
    value !== null &&
    value !== '' &&
    !(typeof value === 'object' && !Object.keys(value).length)

/** What changing to `kind` clears, as a question names it. */
function cleared(action: Item, kind: string, from: ExecutorKindView | undefined, t: TFunction<'build'>) {
    const config = member(action.executor, 'config')
    const settings = isObject(config)
        ? Object.keys(config).map((key) => from?.settings?.find((each) => each.key === key)?.label ?? key)
        : undefined
    const { mapping } = action
    const mode = member(action.result, 'mode')

    return [
        holds(config) &&
            (settings
                ? t(settings.length === 1 ? 'executor.settingOne' : 'executor.settingMany', {
                      names: joinAnd(settings, t)
                  })
                : t('executor.settingsWritten')),
        holds(mapping) &&
            (isObject(mapping)
                ? t('executor.mappingOf', { keys: joinAnd(Object.keys(mapping), t) })
                : t('executor.mappingWritten')),
        !takes(kind, mode) && t('executor.resultMode', { mode: String(mode) })
    ].filter((each): each is string => typeof each === 'string')
}

/** `action` as it runs `to`: a kind it did not run starts empty, or with what it had when it was left. */
function retargeted(action: Item, live: Item | undefined, to: Target, back: Left | undefined): Item {
    const executor: Item = { ...(action.executor as Item), kind: to.kind }
    if (to.connection) executor.connection = to.connection
    else delete executor.connection
    const next: Item = { ...action, executor }
    // Where there was no kind, what is written was written for none, and stays.
    const from = member(action.executor, 'kind')
    if (from === undefined || from === to.kind) return next

    executor.config = back?.config ?? {}
    // Nothing is written where nothing was, and the published action has nothing.
    if (holds(back?.mapping)) next.mapping = back?.mapping
    else if (member(live, 'mapping') !== undefined) next.mapping = {}
    else delete next.mapping

    if (action.result !== undefined && !isObject(action.result)) return next
    const result: Item = { ...(action.result as Item | undefined) }
    if (!takes(to.kind, result.mode)) delete result.mode
    // The one this kind had, where none is there now: one set since is someone's.
    if (result.mode === undefined && back?.mode !== undefined) result.mode = back.mode
    if (result.mode === member(action.result, 'mode')) return next
    if (holds(result) || member(live, 'result') !== undefined) next.result = result
    else delete next.result

    return next
}

export function ExecutorSection({ action, published, document, canEdit, found, put }: SectionForm) {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { client, organization, project } = builder
    const { kinds } = useExecutors(builder)
    // By this project, so that each says whether it may use it.
    const connections = useQuery({
        queryKey: ['connections', organization, project],
        queryFn: () => client.connections(project)
    })
    const [asked, setAsked] = useState<{ to: Target; cleared: string[] }>()
    const left = useRef(new Map<string, Left>())
    // What a choice in a kind's settings took away, to give back when it is made again.
    const dropped = useRef(new Map<string, Item>())

    const executor = action.executor ?? {}
    if (!isObject(executor)) {
        return <p className="soft">{t('executor.notShown')}</p>
    }
    if (!kinds.data || !connections.data) {
        const own = found(['executor'])

        return (
            <div className="edits">
                <ErrorNote error={connections.error}>
                    <button type="button" className="underline" onClick={() => void connections.refetch()}>
                        {t('executor.tryAgain')}
                    </button>
                </ErrorNote>
                {!kinds.error && !connections.error && <p className="soft">{t('executor.loading')}</p>}
                {own.length > 0 && <Problems found={own} />}
            </div>
        )
    }

    const { items, localExecutors = [] } = kinds.data
    const rows = connections.data
    const offeredBy = (id: string | undefined) => {
        if (!id) return localExecutors
        const row = rows.find((each) => each.id === id)
        return items.find((each) => each.kind === row?.kind)?.executors ?? []
    }
    const all = [...items.flatMap((each) => each.executors ?? []), ...localExecutors]
    const kind = typeof executor.kind === 'string' ? executor.kind : undefined
    const connection = typeof executor.connection === 'string' ? executor.connection : undefined
    const current = all.find((each) => each.kind === kind)
    const nameOf = (of: string | undefined) => all.find((each) => each.kind === of)?.name ?? String(of)
    const offered = offeredBy(connection)
    const row = rows.find((each) => each.id === connection)
    const unset = !connection && capabilitiesOf(kind)?.connection === true
    const live = actionsOf(published).find((each) => each.id === action.id)
    const on = strings(member(action.availability, 'environments'))
    const places = environmentsOf(document).filter((place) => on.includes(place.id))
    // What is published through one the project has since lost can be gone back to: it only warns.
    const publishedThrough = member(live?.executor, 'connection')
    const limits = choiceHelp(
        rows.filter((each) => offeredBy(each.id).length),
        row,
        t,
        places
    )
    // Left in this visit and not offered here: still to be chosen, as the question said it could.
    const had = [...left.current.keys()].filter(
        (each) => each !== kind && !offered.some((executor) => executor.kind === each)
    )

    const apply = (to: Target) => {
        if (kind !== undefined && to.kind !== kind) {
            left.current.set(kind, {
                connection,
                config: executor.config,
                mapping: action.mapping,
                mode: member(action.result, 'mode')
            })
        }
        // One write, so that the action is never saved between the two kinds.
        put([], retargeted(action, live, to, left.current.get(to.kind)), 'choice')
    }
    const change = (to: Target) => {
        const lost = to.kind === kind || kind === undefined ? [] : cleared(action, to.kind, current, t)
        if (lost.length) setAsked({ to, cleared: lost })
        else apply(to)
    }
    const through = (id: string | undefined) => {
        const next = offeredBy(id)
        const to =
            next.find((each) => each.kind === kind) ??
            next.find((each) => left.current.has(each.kind)) ??
            next[0]
        if (to) change({ connection: id, kind: to.kind })
    }
    // A kind this connection does not offer comes back with the one it had.
    const choose = (next: string) => {
        const here = offered.some((each) => each.kind === next)
        change({ connection: here ? connection : left.current.get(next)?.connection, kind: next })
    }
    const status =
        row?.status === 'disabled'
            ? t('executor.statusDisabled')
            : row?.status === 'error' || row?.status === 'degraded'
              ? t('executor.statusProblem')
              : row?.status === 'pending'
                ? t('executor.statusPending')
                : undefined
    // What no field here says: the settings say theirs, where there is a kind to draw them for.
    const fields = kind === undefined ? ['connection', 'kind'] : ['connection', 'kind', 'config']
    const rest = found(['executor']).filter((issue) => !fields.includes(String(issue.at[3])))

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            <Labelled
                label={t('executor.connection')}
                help={[status, limits].filter(Boolean).join(' ') || undefined}
                found={found(['executor', 'connection'])}
            >
                {(tied) => (
                    <select
                        {...tied}
                        className="input"
                        value={connection ?? (unset ? '?' : '')}
                        onChange={(event) => through(event.target.value || undefined)}
                    >
                        {unset && (
                            <option value="?" disabled>
                                {t('executor.chooseConnection')}
                            </option>
                        )}
                        {localExecutors.length > 0 && <option value="">{t('executor.noneLocal')}</option>}
                        {rows
                            .filter((each) => offeredBy(each.id).length)
                            .map((each) => (
                                <option
                                    key={each.id}
                                    value={each.id}
                                    disabled={
                                        shut(each) && each.id !== connection && each.id !== publishedThrough
                                    }
                                >
                                    {choiceName(each.name, each, t, places)}
                                </option>
                            ))}
                        {connection && !offeredBy(connection).length && (
                            <option value={connection}>
                                {t('actions.missing', { id: row?.name ?? connection })}
                            </option>
                        )}
                    </select>
                )}
            </Labelled>
            {canEdit && (
                <p className="help">
                    {t('executor.somethingMissing')}{' '}
                    {/* In a tab of its own, so that the draft stays; they are read again on return. */}
                    <Link to="/connections/new" target="_blank" rel="noopener" className="underline">
                        {t('executor.addConnection')}
                    </Link>{' '}
                    {t('executor.opensTab')}
                </p>
            )}
            <Labelled
                label={t('executor.whatItRuns')}
                help={current?.description}
                found={found(['executor', 'kind'])}
            >
                {(tied) => (
                    <select
                        {...tied}
                        className="input"
                        value={kind ?? ''}
                        onChange={(event) => choose(event.target.value)}
                    >
                        {kind === undefined && (
                            <option value="" disabled>
                                {t('executor.chooseOne')}
                            </option>
                        )}
                        {offered.map((each) => (
                            <option key={each.kind} value={each.kind}>
                                {each.name}
                            </option>
                        ))}
                        {kind !== undefined && !offered.some((each) => each.kind === kind) && (
                            <option value={kind}>{t('executor.notOffered', { name: nameOf(kind) })}</option>
                        )}
                        {had.map((each) => (
                            <option key={each} value={each}>
                                {t('executor.asHad', { name: nameOf(each) })}
                            </option>
                        ))}
                    </select>
                )}
            </Labelled>
            {kind !== undefined && (
                <ExecutorSettings
                    key={kind}
                    settings={current?.settings}
                    config={executor.config}
                    live={member(member(live, 'executor'), 'config')}
                    document={document}
                    // One that does not run this kind has no list of it.
                    connection={offered.some((each) => each.kind === kind) ? connection : undefined}
                    found={(path) => found(['executor', 'config', ...path])}
                    put={(path, value, how) => put(['executor', 'config', ...path], value, how)}
                    kept={(at) => {
                        const id = `${kind} ${at}`
                        const held = dropped.current.get(id) ?? {}
                        dropped.current.set(id, held)
                        return held
                    }}
                />
            )}
            {rest.length > 0 && <Problems found={rest} />}
            {asked && (
                <Dialog
                    title={t('executor.changeTitle')}
                    onClose={() => setAsked(undefined)}
                    actions={
                        <>
                            <Button onClick={() => setAsked(undefined)}>{t('executor.cancel')}</Button>
                            <Button
                                variant="danger-main"
                                onClick={() => {
                                    setAsked(undefined)
                                    apply(asked.to)
                                }}
                            >
                                {t('executor.change')}
                            </Button>
                        </>
                    }
                >
                    <p>
                        <Trans
                            i18nKey="executor.clears"
                            ns="build"
                            values={{
                                name: <>{capital(nameOf(asked.to.kind))}</>,
                                cleared: <>{asked.cleared.join(t('executor.clearedJoin'))}</>
                            }}
                        />
                    </p>
                    <p className="soft">{t('executor.bringBack', { name: nameOf(kind) })}</p>
                </Dialog>
            )}
        </fieldset>
    )
}
