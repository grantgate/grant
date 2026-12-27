// SPDX-License-Identifier: Apache-2.0
// New action (04 §9.2): what the button says, where it can run, what it runs, and what that cannot do
// without. Everything else stays at its safe default, and what those defaults ask of a person is said.

import { Button, Field } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type FormEvent, useId, useState } from 'react'
import { actionsOf, afterSaid, capital, type Executor, environmentsOf, summaryOf } from '../action-facts.ts'
import { asked, choicesOf, initial, newAction, readSetting, type Setting } from '../action-new.ts'
import { Dialog } from '../dialog.tsx'
import { isItemList, member } from '../draft-document.ts'
import { ErrorNote } from '../ui.tsx'
import type { Builder } from './configure.tsx'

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
    const { client, organization, document: draft, published, canEdit, edit } = builder
    const form = useId()
    const kinds = useQuery({ queryKey: ['executor-kinds', organization], queryFn: client.executorKinds })
    const connections = useQuery({
        queryKey: ['connections', organization],
        queryFn: () => client.connections()
    })
    const releaseTypes = member(draft, 'releaseTypes')
    const types = isItemList(releaseTypes) ? releaseTypes : []
    const environments = environmentsOf(draft)
    const [label, setLabel] = useState('')
    // The only kind of release there is needs no choosing.
    const [chosenTypes, setTypes] = useState<string[]>(() =>
        types.length === 1 ? [String(types[0]?.id)] : []
    )
    const [places, setPlaces] = useState<string[]>([])
    const [runs, setRuns] = useState('')
    const [answers, setAnswers] = useState<Record<string, Answer>>({})
    const [tried, setTried] = useState(false)
    const [refused, setRefused] = useState<string>()

    const choices = choicesOf(
        connections.data ?? [],
        kinds.data?.items ?? [],
        kinds.data?.localExecutors ?? []
    )
    const choice = choices.find((each) => each.key === runs)
    const settings = choice ? asked(choice.settings, answers, draft) : []
    const read = settings.map((setting) => ({
        setting,
        ...readSetting(setting, answers[setting.key] ?? initial(setting))
    }))
    const missing = {
        label: label.trim() ? undefined : 'Say what the button says.',
        types: chosenTypes.length ? undefined : 'Choose at least one kind of release.',
        runs: choice ? undefined : 'Choose what it runs.'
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
            title="New action"
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>Cancel</Button>
                    <Button type="submit" form={form} variant="main" disabled={!canEdit}>
                        Create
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
                    Try again
                </button>
            </ErrorNote>
            <form id={form} className="newaction" onSubmit={create} noValidate>
                <Field
                    label="What the button says"
                    value={label}
                    maxLength={60}
                    autoFocus
                    onChange={(event) => setLabel(event.target.value)}
                    error={tried ? missing.label : undefined}
                />
                <Choices
                    legend="Kinds of release it is for"
                    options={types.map((type) => ({
                        id: String(type.id),
                        name: String(type.name ?? type.id)
                    }))}
                    chosen={chosenTypes}
                    onChoose={setTypes}
                    error={tried ? missing.types : undefined}
                />
                <Choices
                    legend="Where it can run"
                    options={environments}
                    chosen={places}
                    onChoose={setPlaces}
                />
                <Labelled label="Runs" error={tried ? missing.runs : undefined}>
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
                            <option value="">Choose one</option>
                            {choices.map((each) => (
                                <option key={each.key} value={each.key}>
                                    {each.label}
                                </option>
                            ))}
                        </select>
                    )}
                </Labelled>
                <p className="help">
                    Something missing?{' '}
                    {/* In a tab of its own, so that what is typed here stays; they are read again on return. */}
                    <Link to="/connections/new" target="_blank" rel="noopener" className="underline">
                        Add a connection
                    </Link>{' '}
                    (opens in a new tab).
                </p>
                {read.map(({ setting, error }) => (
                    <SettingField
                        key={`${runs} ${setting.key}`}
                        setting={setting}
                        value={answers[setting.key] ?? initial(setting)}
                        error={tried ? error : undefined}
                        onChange={(value) => setAnswers((now) => ({ ...now, [setting.key]: value }))}
                    />
                ))}
                <Guarded draft={draft} places={places} />
                {refused && (
                    <p role="alert" className="fault">
                        {refused}
                    </p>
                )}
            </form>
        </Dialog>
    )
}

/** What the defaults will ask of a person, in the places chosen. */
function Guarded({ draft, places }: { draft: unknown; places: string[] }) {
    if (!places.length) return null

    const plain = { availability: { environments: places } }
    const { before, also } = summaryOf(plain, draft, new Map<string, Executor>())
    // No rule names it yet, and any may come to.
    const others = ['rules', ...also.filter((each) => each !== 'a rule')].join(' or ')

    return (
        <p className="soft" role="status">
            {before.length
                ? `A run of it will start after ${afterSaid(before)}. ${capital(others)} may ask for more.`
                : `Nobody will have to confirm or approve a run of it, though ${others} may ask for it.`}
        </p>
    )
}

function Choices({
    legend,
    options,
    chosen,
    onChoose,
    error
}: {
    legend: string
    options: ReadonlyArray<{ id: string; name: string }>
    chosen: string[]
    onChoose: (chosen: string[]) => void
    error?: string
}) {
    return (
        <fieldset className="control">
            <legend className="label">{legend}</legend>
            <div className="choices">
                {options.map((option) => (
                    <label key={option.id} className="check">
                        <input
                            type="checkbox"
                            checked={chosen.includes(option.id)}
                            onChange={(event) =>
                                onChoose(
                                    options
                                        .map((each) => each.id)
                                        .filter((id) =>
                                            id === option.id ? event.target.checked : chosen.includes(id)
                                        )
                                )
                            }
                        />
                        {option.name}
                    </label>
                ))}
            </div>
            {error && <p className="fault">{error}</p>}
        </fieldset>
    )
}

interface Tied {
    id: string
    'aria-invalid'?: boolean
    'aria-describedby'?: string
}

/** A control of its own kind with its label, what helps and what is wrong, as `Field` has them. */
function Labelled({
    label,
    help,
    error,
    children
}: {
    label: string
    help?: string
    error?: string
    children: (tied: Tied) => React.ReactNode
}) {
    const id = useId()
    const by = [help && `${id}-help`, error && `${id}-error`].filter(Boolean).join(' ')

    return (
        <div className="control">
            <label className="label" htmlFor={id}>
                {label}
            </label>
            {children({ id, 'aria-invalid': error ? true : undefined, 'aria-describedby': by || undefined })}
            {help && (
                <p className="help" id={`${id}-help`}>
                    {help}
                </p>
            )}
            {error && (
                <p className="fault" id={`${id}-error`}>
                    {error}
                </p>
            )}
        </div>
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
        <Labelled label={label} help={asJson ? `${help} Written as JSON.` : help} error={error}>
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
                            <option value="">Choose one</option>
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
