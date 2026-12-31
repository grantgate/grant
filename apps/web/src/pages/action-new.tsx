// SPDX-License-Identifier: Apache-2.0
// New action (04 §9.2): what the button says, where it can run, what it runs, and what that cannot do
// without. Everything else stays at its safe default, and what those defaults ask of a person is said.

import { Button, Field } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type FormEvent, useId, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    actionsOf,
    capital,
    type Executor,
    environmentsOf,
    releaseTypesOf,
    summaryOf
} from '../action-facts.ts'
import { asked, choicesOf, initial, newAction, readSetting, type Setting } from '../action-new.ts'
import { askText } from '../builder-words.ts'
import { choiceHelp, choiceName, shut } from '../connection-choice.ts'
import { Dialog } from '../dialog.tsx'
import type { DraftWord } from '../draft-saver.ts'
import { ErrorNote } from '../ui.tsx'
import { Choices } from './choices.tsx'
import type { Builder } from './configure.tsx'
import { Labelled } from './labelled.tsx'

type Answer = string | boolean

export function NewAction({
    builder,
    onClose,
    onMade
}: {
    builder: Builder
    onClose: () => void
    onMade: () => void
}) {
    const { t } = useTranslation('build')
    const { client, organization, project, document: draft, published, canEdit, edit } = builder
    const form = useId()
    const kinds = useQuery({ queryKey: ['executor-kinds', organization], queryFn: client.executorKinds })
    const connections = useQuery({
        queryKey: ['connections', organization, project],
        queryFn: () => client.connections(project)
    })
    const types = releaseTypesOf(draft)
    const environments = environmentsOf(draft)
    const [label, setLabel] = useState('')
    // The only kind of release there is needs no choosing.
    const [chosenTypes, setTypes] = useState<string[]>(() => (types.length === 1 ? [types[0]?.id ?? ''] : []))
    const [places, setPlaces] = useState<string[]>([])
    const [runs, setRuns] = useState('')
    const [answers, setAnswers] = useState<Record<string, Answer>>({})
    const [tried, setTried] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()

    const choices = choicesOf(
        connections.data ?? [],
        kinds.data?.items ?? [],
        kinds.data?.localExecutors ?? []
    )
    const choice = choices.find((each) => each.key === runs)
    const rowOf = (id: string | undefined) => connections.data?.find((each) => each.id === id)
    const at = environments.filter((place) => places.includes(place.id))
    const limits = choiceHelp(
        choices.flatMap((each) => rowOf(each.connection) ?? []),
        rowOf(choice?.connection),
        t,
        at
    )
    const settings = choice ? asked(choice.settings, answers, draft) : []
    const read = settings.map((setting) => ({
        setting,
        ...readSetting(setting, answers[setting.key] ?? initial(setting))
    }))
    const missing = {
        label: label.trim() ? undefined : t('newAction.sayLabel'),
        types: chosenTypes.length ? undefined : t('newAction.chooseType'),
        runs: choice ? undefined : t('newAction.chooseRuns')
    }
    const whole = !missing.label && !missing.types && choice && read.every((each) => !each.error)

    const create = (event: FormEvent) => {
        event.preventDefault()
        setTried(true)
        if (!canEdit || !whole || !choice) return

        const config = Object.fromEntries(read.map(({ setting, value }) => [setting.key, value]))
        const actions = actionsOf(draft)
        const made = newAction(
            { label, releaseTypes: chosenTypes, environments: places, choice, config },
            actions,
            actionsOf(published)
        )
        const why = edit(['actions'], [...actions, made], 'choice')
        setRefused(why)
        if (why === undefined) onMade()
    }

    return (
        <Dialog
            title={t('newAction.title')}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('actions.cancel')}</Button>
                    <Button type="submit" form={form} variant="main" disabled={!canEdit}>
                        {t('newAction.create')}
                    </Button>
                </>
            }
        >
            <ErrorNote error={kinds.error ?? connections.error}>
                <button
                    type="button"
                    className="underline"
                    onClick={() => {
                        void kinds.refetch()
                        void connections.refetch()
                    }}
                >
                    {t('newAction.tryAgain')}
                </button>
            </ErrorNote>
            <form id={form} className="newaction" onSubmit={create} noValidate>
                <Field
                    label={t('newAction.buttonLabel')}
                    value={label}
                    maxLength={60}
                    autoFocus
                    onChange={(event) => setLabel(event.target.value)}
                    error={tried ? missing.label : undefined}
                />
                <Choices
                    legend={t('newAction.kindsLegend')}
                    options={types}
                    chosen={chosenTypes}
                    onChoose={setTypes}
                    error={tried ? missing.types : undefined}
                />
                <Choices
                    legend={t('newAction.placesLegend')}
                    options={environments}
                    chosen={places}
                    onChoose={setPlaces}
                />
                <Labelled
                    label={t('newAction.runsLabel')}
                    help={limits}
                    error={tried ? missing.runs : undefined}
                >
                    {(tied) => (
                        <select
                            {...tied}
                            className="input"
                            value={runs}
                            onChange={(event) => {
                                setRuns(event.target.value)
                                setAnswers({})
                            }}
                        >
                            <option value="">{t('newAction.chooseOne')}</option>
                            {choices.map((each) => (
                                <option
                                    key={each.key}
                                    value={each.key}
                                    disabled={shut(rowOf(each.connection))}
                                >
                                    {choiceName(each.label, rowOf(each.connection), t, at)}
                                </option>
                            ))}
                        </select>
                    )}
                </Labelled>
                <p className="help">
                    {t('newAction.missingHelp')}{' '}
                    {/* In a tab of its own, so that what is typed here stays; they are read again on return. */}
                    <Link to="/connections/new" target="_blank" rel="noopener" className="underline">
                        {t('newAction.addConnection')}
                    </Link>{' '}
                    {t('newAction.opensTab')}
                </p>
                {read.map(({ setting, error }) => (
                    <SettingField
                        key={`${runs} ${setting.key}`}
                        setting={setting}
                        value={answers[setting.key] ?? initial(setting)}
                        error={tried && error ? t(error) : undefined}
                        onChange={(value) => setAnswers((now) => ({ ...now, [setting.key]: value }))}
                    />
                ))}
                <Guarded draft={draft} places={places} />
                {refused && (
                    <p role="alert" className="fault">
                        {t(refused)}
                    </p>
                )}
            </form>
        </Dialog>
    )
}

/** What the defaults will ask of a person, in the places chosen. */
function Guarded({ draft, places }: { draft: unknown; places: string[] }) {
    const { t } = useTranslation('build')
    if (!places.length) return null

    const plain = { availability: { environments: places } }
    const { beforeAsks, alsoKeys } = summaryOf(plain, draft, new Map<string, Executor>())
    // No rule names it yet, and any may come to.
    const others = [
        t('actions.alsoRules'),
        ...alsoKeys.filter((each) => each !== 'rule').map(() => t('actions.alsoHours'))
    ].join(t('actions.listOr'))
    const asks = askText(beforeAsks, t)

    return (
        <p className="soft" role="status">
            <Trans
                i18nKey={asks ? 'actions.guardedAfter' : 'actions.guardedNobody'}
                ns="build"
                values={{ asks: <>{asks}</>, others: <>{asks ? capital(others) : others}</> }}
            />
        </p>
    )
}

const shown = (example: unknown) =>
    example === undefined ? undefined : typeof example === 'string' ? example : JSON.stringify(example)

function SettingField({
    setting,
    value,
    error,
    onChange
}: {
    setting: Setting
    value: Answer
    error?: string
    onChange: (value: Answer) => void
}) {
    const { t } = useTranslation('build')
    const { label, help, type } = setting

    if (type === 'boolean') {
        return (
            <label className="check">
                <input
                    type="checkbox"
                    checked={value === true}
                    onChange={(event) => onChange(event.target.checked)}
                />
                <span>
                    {label}
                    <span className="help">{help}</span>
                </span>
            </label>
        )
    }

    const asJson = type === 'map' || type === 'group' || type === 'list'

    return (
        <Labelled
            label={label}
            help={asJson ? (help ? `${help} ${t('newAction.asJson')}` : t('newAction.asJson')) : help}
            error={error}
        >
            {(tied) => {
                const common = {
                    ...tied,
                    className: 'input',
                    value: String(value),
                    placeholder: shown(setting.example),
                    spellCheck: false
                }
                if (type === 'choice') {
                    return (
                        <select {...common} onChange={(event) => onChange(event.target.value)}>
                            <option value="">{t('newAction.chooseOne')}</option>
                            {setting.options?.map((option) => (
                                <option key={option}>{option}</option>
                            ))}
                        </select>
                    )
                }
                if (asJson || setting.multiline) {
                    return (
                        <textarea {...common} rows={3} onChange={(event) => onChange(event.target.value)} />
                    )
                }

                return (
                    <input
                        {...common}
                        inputMode={type === 'number' ? 'numeric' : undefined}
                        onChange={(event) => onChange(event.target.value)}
                    />
                )
            }}
        </Labelled>
    )
}
