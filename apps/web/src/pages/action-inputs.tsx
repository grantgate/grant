// SPDX-License-Identifier: Apache-2.0
// Inputs (04 §10.4): what a press of the button asks for, in the order it asks. With none, one press runs.

import {
    GRANT_CONTEXT,
    INPUT_TYPES,
    type InputType,
    inputKey,
    LIMITS,
    RUNNABLE_INPUT_TYPES
} from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import type { TFunction } from 'i18next'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { actionsOf, capital, emptied } from '../action-facts.ts'
import { joinAnd } from '../builder-words.ts'
import { isItemList, isObject, keyOf, member, type Path, type Step } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { type Reader, readersOf } from '../input-readers.ts'
import type { SectionForm } from './action-basics.tsx'
import { ExpressionField } from './expression-field.tsx'
import { checksOf, InputChecks } from './input-checks.tsx'
import { InputDefault } from './input-default.tsx'
import { InputOptions } from './input-options.tsx'
import { Labelled } from './labelled.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'

type Item = Record<string, unknown>

/** Publishing refuses the types a run cannot ask for yet, so they are not offered. */
const RUNS = new Set<InputType>(RUNNABLE_INPUT_TYPES)

/** The types to choose among: one that is written already stays, said to be one that does not run. */
const types = (written: InputType | undefined, t: TFunction<'build'>) =>
    INPUT_TYPES.filter((each) => RUNS.has(each) || each === written).map((each) => (
        <option key={each} value={each}>
            {t(`inputs.type.${each}`)}
            {!RUNS.has(each) && t('inputs.notAvailable')}
        </option>
    ))

/** The fields of an input that have a control here, which says what is wrong with it. */
const CONTROLS = ['key', 'label', 'type', 'required', 'help', 'default', 'visibleWhen']
const takesOptions = (type: unknown) => type === 'select' || type === 'multiselect'
/** The types whose `filter` narrows what is offered. */
const NARROWED = new Set<unknown>(['release', 'environment', 'user'])

/** `input` with another type: without what that type has no use for, and would have no box to take out. */
function retyped(input: Item, type: InputType, live: Item | undefined) {
    const next: Item = { ...input, type }
    // A value of one type is none of another; an expression stays, but for a secret, which has none.
    if (!isObject(input.default) || type === 'secret') delete next.default
    if (!takesOptions(type)) delete next.options
    if (!NARROWED.has(type)) delete next.filter
    if (isObject(input.validation)) {
        const taken = new Set(checksOf(type).map((check) => check.key))
        const left = Object.entries(input.validation).filter(([key]) => taken.has(key))
        // Nothing left is written only where the published input writes checks of its own.
        if (left.length || member(live, 'validation') !== undefined)
            next.validation = Object.fromEntries(left)
        else delete next.validation
    }

    return next
}

/** Whether the rows here say a problem themselves: `path` is where it stands in the action. */
export function saidByInputs(path: readonly Step[], _code: string, action: Item) {
    return path[0] === 'inputs' && path.length > 1 && isItemList(action.inputs)
}

const nameOf = (input: Item, unnamed: string) => String(input.label || input.key || unnamed)
/** What reads an input, as the page says it. */
const readerWords = (reader: Reader, t: TFunction<'build'>) => {
    if (reader.kind === 'input') return t('inputs.reader.input', { name: reader.name })
    if (reader.kind === 'own')
        return t('inputs.reader.own', { name: t(`inputs.reader.field.${reader.field}`) })

    return t(`inputs.reader.${reader.kind}`)
}
/** The key no input of `inputs` has, to start a new one with. */
function freeKey(inputs: readonly Item[]) {
    const taken = new Set(inputs.map((input) => input.key))
    let key = 'input'
    for (let next = 2; taken.has(key); next += 1) key = `input_${next}`

    return key
}

export function Inputs({ action, published, canEdit, found, put }: SectionForm) {
    const { t } = useTranslation('build')
    const list = useRef<HTMLOListElement>(null)
    const select = useRef<HTMLSelectElement>(null)
    const order = useOrder(list)
    const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
    const [type, setType] = useState<InputType>('text')
    // The row whose Remove did nothing, to say why while something still reads it.
    const [kept, setKept] = useState<string>()
    // The key of the input just added, to open and go to once it is drawn.
    const added = useRef<string | null>(null)
    const id = useId()

    const written = action.inputs ?? []
    const inputs = isItemList(written) ? written : []

    useEffect(() => {
        const input = added.current === null ? undefined : inputs.find((each) => each.key === added.current)
        if (!input) return
        added.current = null
        const key = keyOf(input) as string
        order.focusNext(() => list.current?.querySelector<HTMLInputElement>(`[data-key="${key}"] input`))
        setOpen((was) => new Set(was).add(key))
    })

    if (!isItemList(written)) {
        return <p className="soft">{t('inputs.notList')}</p>
    }

    const was = actionsOf(published).find((each) => each.id === action.id)
    const add = () => {
        const key = freeKey(inputs)
        added.current = key
        put(['inputs'], [...inputs, { key, label: t('inputs.newInput'), type }], 'choice')
    }
    const move = (at: number, way: -1 | 1) => {
        const next = [...inputs]
        const [input] = next.splice(at, 1) as [Item]
        next.splice(at + way, 0, input)
        order.moved(keyOf(input) as string, way, nameOf(input, t('inputs.unnamed')), at + way + 1)
        put(['inputs'], next, 'choice')
    }
    const remove = (at: number) => {
        const input = inputs[at] as Item
        const key = keyOf(input) as string
        if (readersOf(input, action).length) {
            setKept(key)
            return
        }
        setKept(undefined)
        // The button that is in its place then, or in the last one's; the way to add one where none is left.
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove="input"]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? select.current
        })
        // The last one gone leaves no list where the published action has none.
        if (inputs.length === 1 && was?.inputs === undefined) put(['inputs'], undefined, 'choice')
        else put(['inputs', { key }], undefined, 'choice')
    }

    return (
        <div className="inputs">
            {!inputs.length && <p className="soft">{t('inputs.empty')}</p>}
            <ol className="inputrows" ref={list}>
                {inputs.map((input, at) => {
                    const key = keyOf(input) as string
                    const opened = open.has(key)
                    const own = found(['inputs', { key }])
                    const readers = kept === key ? readersOf(input, action) : []

                    return (
                        <li key={key} data-key={key} className="inputrow">
                            {canEdit && (
                                <OrderButtons
                                    name={t('inputs.orderName', {
                                        name: nameOf(input, t('inputs.unnamed'))
                                    })}
                                    first={at === 0}
                                    last={at === inputs.length - 1}
                                    onMove={(way) => move(at, way)}
                                />
                            )}
                            <div className="inputrow__what">
                                <div className="inputrow__head">
                                    <span className="inputrow__name phone-only">
                                        {nameOf(input, t('inputs.unnamed'))}
                                    </span>
                                    <button
                                        type="button"
                                        className="inputrow__name edits"
                                        aria-expanded={opened}
                                        onClick={() =>
                                            setOpen((now) => {
                                                const next = new Set(now)
                                                if (!next.delete(key)) next.add(key)
                                                return next
                                            })
                                        }
                                    >
                                        {nameOf(input, t('inputs.unnamed'))}
                                    </button>
                                    <span className="soft">
                                        {typeof input.type === 'string' &&
                                        (INPUT_TYPES as readonly string[]).includes(input.type)
                                            ? t(`inputs.type.${input.type as InputType}`)
                                            : input.type
                                              ? String(input.type)
                                              : t('inputs.noType')}
                                        {input.required === true && t('inputs.requiredSuffix')}
                                    </span>
                                    {canEdit && (
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            className="edits"
                                            data-remove="input"
                                            aria-label={t('inputs.removeInput', {
                                                name: nameOf(input, t('inputs.unnamed'))
                                            })}
                                            onClick={() => remove(at)}
                                        >
                                            {t('mapping.remove')}
                                        </Button>
                                    )}
                                </div>
                                {readers.length > 0 && (
                                    <p className="help" role="alert">
                                        {t(readers.length === 1 ? 'inputs.readsOne' : 'inputs.readsMany', {
                                            names: capital(
                                                joinAnd(
                                                    readers.map((reader) => readerWords(reader, t)),
                                                    t
                                                )
                                            )
                                        })}
                                    </p>
                                )}
                                {opened && (
                                    <InputFields
                                        input={input}
                                        action={action}
                                        inputs={inputs}
                                        live={publishedInput(was, input)}
                                        canEdit={canEdit}
                                        found={own}
                                        put={(field, value, kind) =>
                                            put(['inputs', { key }, ...[field].flat()], value, kind)
                                        }
                                    />
                                )}
                                {own.length > 0 && (
                                    // Opened, the fields say them; they are left out on a narrow screen.
                                    <div className={opened ? 'phone-only' : undefined}>
                                        <Problems found={own} />
                                    </div>
                                )}
                            </div>
                        </li>
                    )
                })}
            </ol>
            {order.status}
            {canEdit && inputs.length >= LIMITS.inputs && (
                <p className="soft edits">{t('inputs.max', { count: LIMITS.inputs })}</p>
            )}
            {canEdit && inputs.length < LIMITS.inputs && (
                <div className="inputs__add edits">
                    <label htmlFor={id}>{t('inputs.typeNew')}</label>
                    <select
                        ref={select}
                        id={id}
                        className="input"
                        value={type}
                        onChange={(event) => setType(event.target.value as InputType)}
                    >
                        {types(undefined, t)}
                    </select>
                    <Button onClick={add}>{t('inputs.addInput')}</Button>
                </div>
            )}
        </div>
    )
}

const publishedInput = (action: Item | undefined, input: Item) =>
    Array.isArray(action?.inputs)
        ? action.inputs.find((each): each is Item => isObject(each) && each.key === input.key)
        : undefined

interface InputForm {
    input: Item
    action: Item
    inputs: readonly Item[]
    /** The published input of the same key. */
    live: Item | undefined
    canEdit: boolean
    /** What is wrong with this input. */
    found: readonly Located[]
    /** Writes a field of the input, or what is at a path under it. */
    put: (field: string | Path, value: unknown, kind?: 'typing' | 'choice') => void
}

function InputFields({ input, action, inputs, live, canEdit, found, put }: InputForm) {
    const { t } = useTranslation('build')
    // Where a problem stands in the input: what follows `actions`, the action, `inputs` and the input.
    const at = (field: string) => found.filter((issue) => issue.at[4] === field)
    const type = input.type as InputType
    // Options and checks have their boxes only on a type that takes them; elsewhere they are listed below.
    const checked = checksOf(type).length > 0
    const blocks = [...(takesOptions(type) ? ['options'] : []), ...(checked ? ['validation'] : [])]
    const rest = found.filter((issue) => ![...CONTROLS, ...blocks].includes(String(issue.at[4])))
    const filter = member(input, 'filter')
    const when = input.visibleWhen
    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            <Labelled label={t('inputs.label')} found={at('label')}>
                {(tied) => (
                    <input
                        {...tied}
                        className="input"
                        value={String(input.label ?? '')}
                        maxLength={60}
                        onChange={(event) => put('label', event.target.value)}
                    />
                )}
            </Labelled>
            <KeyField input={input} action={action} inputs={inputs} found={at('key')} put={put} />
            <Labelled label={t('inputs.typeLabel')} found={at('type')}>
                {(tied) => (
                    <select
                        {...tied}
                        className="input"
                        value={INPUT_TYPES.includes(type) ? type : ''}
                        // One write, so that the input is never saved half changed.
                        onChange={(event) =>
                            put([], retyped(input, event.target.value as InputType, live), 'choice')
                        }
                    >
                        {!INPUT_TYPES.includes(type) && (
                            <option value="" disabled>
                                {t('inputs.chooseType')}
                            </option>
                        )}
                        {types(type, t)}
                    </select>
                )}
            </Labelled>
            {type === 'secret' && <p className="help">{t('inputs.secretHelp')}</p>}
            <label className="check">
                <input
                    type="checkbox"
                    checked={input.required === true}
                    onChange={(event) => {
                        // Unticked, it is written only where the published input writes it so.
                        const none = member(live, 'required') === false ? false : undefined
                        put('required', event.target.checked || none, 'choice')
                    }}
                />
                {t('inputs.required')}
            </label>
            {at('required').length > 0 && <Problems found={at('required')} />}
            <Labelled label={t('inputs.help')} help={t('inputs.helpHelp')} found={at('help')}>
                {(tied) => (
                    <textarea
                        {...tied}
                        className="input"
                        rows={2}
                        maxLength={300}
                        value={String(input.help ?? '')}
                        onChange={(event) => put('help', event.target.value || emptied(live, 'help'))}
                    />
                )}
            </Labelled>
            {takesOptions(type) && (
                <InputOptions input={input} canEdit={canEdit} found={at('options')} put={put} />
            )}
            <InputDefault input={input} live={live} found={at('default')} put={put} />
            <InputChecks input={input} live={live} found={checked ? at('validation') : []} put={put} />
            {NARROWED.has(type) && isObject(filter) && Object.keys(filter).length > 0 && (
                <p className="help">{t('inputs.filterNarrow')}</p>
            )}
            <ExpressionField
                label={t('inputs.askedWhen')}
                context="input.visibleWhen"
                value={typeof when === 'string' ? when : ''}
                problems={at('visibleWhen')}
                help={t('inputs.askedHelp')}
                onChange={(value) => put('visibleWhen', value || emptied(live, 'visibleWhen'))}
            />
            {rest.length > 0 && <Problems found={rest} />}
        </fieldset>
    )
}

/** Written when it is left, as what is half typed is no key to read the input by. */
function KeyField({
    input,
    action,
    inputs,
    found,
    put
}: Pick<InputForm, 'input' | 'action' | 'inputs' | 'found' | 'put'>) {
    const { t } = useTranslation('build')
    const key = String(input.key ?? '')
    const [typed, setTyped] = useState(key)
    useEffect(() => setTyped(key), [key])
    const readers = readersOf(input, action, true)
    // Something may come to read it while another is half typed: the field says what the input has.
    if (readers.length && typed !== key) setTyped(key)

    let problem: string | undefined
    if (typed !== key) {
        if (typed === GRANT_CONTEXT) {
            problem = t('inputs.keyReserved', { name: GRANT_CONTEXT })
        } else if (!inputKey.safeParse(typed).success) {
            problem = t('inputs.keyFormat')
        } else if (inputs.some((each) => keyOf(each) !== keyOf(input) && each.key === typed)) {
            problem = t('inputs.keyTaken')
        }
    }
    const one = readers.length === 1
    const held = readers.length
        ? t(one ? 'inputs.heldOne' : 'inputs.heldMany', {
              names: capital(
                  joinAnd(
                      readers.map((reader) => readerWords(reader, t)),
                      t
                  )
              )
          })
        : undefined
    const write = () => {
        if (typed !== key && !problem) put('key', typed, 'choice')
    }

    return (
        <Labelled
            label={t('inputs.key')}
            help={held ?? t('inputs.keyHelp', { key })}
            error={problem}
            found={found}
        >
            {(tied) => (
                <input
                    {...tied}
                    className="input input--code"
                    value={typed}
                    readOnly={held !== undefined}
                    spellCheck={false}
                    onChange={(event) => setTyped(event.target.value)}
                    onBlur={write}
                    onKeyDown={(event) => event.key === 'Enter' && write()}
                />
            )}
        </Labelled>
    )
}
