// SPDX-License-Identifier: Apache-2.0
// The form of `executor.config`, drawn from what the kind declares of its settings (11 §17.4). It describes
// and never judges: what it cannot draw stays as it is written, to be changed in the JSON.

import { emptied, listed } from '../action-facts.ts'
import type { ExecutorSettingView } from '../api.ts'
import { isObject, member } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'
import { TypedBox } from './typed-box.tsx'

type Put = (key: string, value: unknown, kind?: 'typing' | 'choice') => void

interface Settings {
    /** Absent: the kind declares none, or is not offered here. */
    settings: readonly ExecutorSettingView[] | undefined
    config: unknown
    /** The published `executor.config`. */
    live: unknown
    document: unknown
    /** What is wrong with one setting, or with the whole where no key is given. */
    found: (key?: string) => Located[]
    put: Put
}

/** What the project's sources give a setting that is left out, as publishing reads them. */
function given(
    setting: ExecutorSettingView,
    settings: readonly ExecutorSettingView[],
    config: unknown,
    document: unknown
): string | undefined {
    const { fromSource } = setting
    const sources = member(document, 'sources')
    if (!fromSource || !Array.isArray(sources)) return undefined

    let beside: unknown
    const { matching } = fromSource
    if (matching) {
        const other = settings.find((each) => each.key === matching)
        beside = member(config, matching) || (other && given(other, settings, config, document))
    }
    const source = sources.find(
        (each) =>
            member(each, 'kind') === fromSource.kind &&
            (matching === undefined ||
                String(member(each, matching)).toLowerCase() === String(beside).toLowerCase())
    )
    const value = member(source, fromSource.field)

    return typeof value === 'string' && value ? value : undefined
}

export function ExecutorSettings({ settings, config, live, document, found, put }: Settings) {
    if (config !== undefined && !isObject(config)) {
        return (
            <>
                <p className="soft">Its settings are written as something else: change them in the JSON.</p>
                <Problems found={found()} />
            </>
        )
    }
    const values = config ?? {}
    if (!settings) {
        return (
            <>
                <p className="help">Its settings are changed in the JSON of the configuration.</p>
                <Problems found={found()} />
            </>
        )
    }

    const standing = (key: string) =>
        member(values, key) ?? settings.find((each) => each.key === key)?.default
    // One of use only while the choice beside it says so is left out, with what is written for it.
    const shown = settings.filter(
        ({ when }) => !when || (when.is as readonly unknown[]).includes(standing(when.key))
    )
    const others = Object.keys(values).filter((key) => !settings.some((each) => each.key === key))
    const unsaid = found().filter((issue) => !shown.some((each) => each.key === issue.at[4]))

    return (
        <>
            {shown.map((setting) => (
                <Setting
                    key={setting.key}
                    setting={setting}
                    value={member(values, setting.key)}
                    live={live}
                    from={given(setting, settings, values, document)}
                    found={found(setting.key)}
                    put={put}
                />
            ))}
            {others.length > 0 && (
                <p className="help">
                    It also writes {listed(others)}: changed in the JSON of the configuration.
                </p>
            )}
            {unsaid.length > 0 && <Problems found={unsaid} />}
        </>
    )
}

interface OneSetting {
    setting: ExecutorSettingView
    value: unknown
    live: unknown
    /** What the sources give where it is left out. */
    from: string | undefined
    found: Located[]
    put: Put
}

/** What a setting's help says, with what an empty box stands for, or that something has to be in it. */
function helpOf(
    { type, help, required, default: unwritten }: ExecutorSettingView,
    value: unknown,
    from?: string
) {
    if (type === 'boolean') return help
    if (from) return `${help} Left empty, it is ${from}, from the project’s sources.`
    if (unwritten !== undefined) {
        const said = (type === 'text' && unwritten !== '') || type === 'number'
        return said ? `${help} Left empty, it is ${String(unwritten)}.` : help
    }
    const empty = value === undefined || value === null || value === ''

    // A hint only: what a run cannot do without is for the server's check to say.
    return required && empty ? `Still to be filled in. ${help}` : help
}

function Setting({ setting, value, live, from, found, put }: OneSetting) {
    const { key, label, type } = setting
    const help = helpOf(setting, value, from)
    const elsewhere = (words: string) => (
        <div>
            <p className="help">{words}</p>
            {found.length > 0 && <Problems found={found} />}
        </div>
    )
    const none = () => emptied(live, key)

    if (type !== 'text' && type !== 'number' && type !== 'boolean' && type !== 'choice') {
        return elsewhere(`${label}: changed in the JSON of the configuration.`)
    }
    const fits = type === 'number' ? 'number' : type === 'boolean' ? 'boolean' : 'string'
    if (value !== undefined && value !== null && typeof value !== fits) {
        return elsewhere(`${label} is written as something else: change it in the JSON of the configuration.`)
    }

    if (type === 'number') {
        return (
            <TypedBox
                label={label}
                kind="whole"
                value={value}
                help={help}
                found={found}
                onWrite={(next) => put(key, next === undefined ? none() : next)}
            />
        )
    }
    if (type === 'boolean') {
        const left = setting.default === true

        return (
            <div>
                <label className="check">
                    <input
                        type="checkbox"
                        checked={(value ?? left) === true}
                        onChange={(event) => {
                            const next = event.target.checked
                            // What leaving it out means is not written, unless the published action does.
                            const same = next === left && member(live, key) === undefined
                            put(key, same ? undefined : next, 'choice')
                        }}
                    />
                    {label}
                </label>
                <p className="help">{help}</p>
                {found.length > 0 && <Problems found={found} />}
            </div>
        )
    }

    const text = typeof value === 'string' ? value : ''

    return (
        <Labelled label={label} help={help} found={found}>
            {(tied) => {
                const common = {
                    ...tied,
                    className: 'input input--code',
                    value: text,
                    spellCheck: false,
                    placeholder: from ?? (typeof setting.example === 'string' ? setting.example : undefined)
                }
                if (type === 'choice') {
                    const options = setting.options ?? []
                    const unwritten =
                        typeof setting.default === 'string' ? `Left at ${setting.default}` : 'Choose one'

                    return (
                        <select
                            {...tied}
                            className="input"
                            value={text}
                            onChange={(event) => put(key, event.target.value || none(), 'choice')}
                        >
                            <option value="">{unwritten}</option>
                            {options.map((option) => (
                                <option key={option}>{option}</option>
                            ))}
                            {text && !options.includes(text) && <option value={text}>missing: {text}</option>}
                        </select>
                    )
                }
                const write = (next: string) => put(key, next || none())

                return setting.multiline ? (
                    <textarea {...common} rows={3} onChange={(event) => write(event.target.value)} />
                ) : (
                    <input {...common} onChange={(event) => write(event.target.value)} />
                )
            }}
        </Labelled>
    )
}
