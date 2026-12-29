// SPDX-License-Identifier: Apache-2.0
// The form of one block of a card: its boxes, each with the names it can be made of and what is wrong in it.
// A text a block can be without is taken out once emptied; what no box shows is said under the block.

import { type BlockKind, CARD_LIMITS, type CardIssue, isHowToApprove } from '@grantgate/card-model'
import { Button, ErrorIcon, PlusIcon } from '@grantgate/ui'
import { useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { isItemList, keyOf, type Path } from '../draft-document.ts'
import { asWritten, textOf } from '../environment-facts.ts'
import { useBuilder } from './configure.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { type Names, TemplateField } from './template-field.tsx'

type Item = Record<string, unknown>

export interface FormProps {
    block: Item
    kind: BlockKind | undefined
    /** Where the block is in the card, as its problems name it: `blocks[2]`. */
    at: string
    /** And in the draft. */
    path: Path
    issues: CardIssue[]
    names: Names
    /** What one entry of each source of a list holds, for the line of a list. */
    itemNames: Readonly<Record<string, readonly string[]>>
    /** Whether the message is a run's, which alone has decisions. */
    ofRun: boolean
    /** Of the sample's card: null where the message has none. */
    status: unknown
    /** Whether the message is the one that asks for an approval. */
    asking: boolean
    change: (path: Path, value: unknown, how?: 'typing' | 'choice') => void
}

/** The text boxes of a kind: the field, its label, and whether a block of the kind can be without it. */
const TEXTS: Partial<Record<BlockKind, ReadonlyArray<BoxOf>>> = {
    header: [
        { field: 'title', label: 'cards.title_', oneLine: true },
        { field: 'subtitle', label: 'cards.subtitle', oneLine: true, optional: true }
    ],
    status: [{ field: 'text', label: 'cards.besideStatus', oneLine: true, optional: true }],
    text: [{ field: 'text', label: 'cards.blockText' }],
    context: [{ field: 'text', label: 'cards.blockContext' }],
    image: [
        { field: 'url', label: 'cards.imageUrl', oneLine: true },
        { field: 'alt', label: 'cards.imageAlt', oneLine: true }
    ]
}

interface BoxOf {
    field: string
    label:
        | 'cards.title_'
        | 'cards.subtitle'
        | 'cards.besideStatus'
        | 'cards.blockText'
        | 'cards.blockContext'
        | 'cards.imageUrl'
        | 'cards.imageAlt'
        | 'cards.factLabel'
        | 'cards.factValue'
        | 'cards.listTitle'
        | 'cards.listItem'
    oneLine?: boolean
    optional?: boolean
}

export const found = (issues: CardIssue[], at: string) =>
    issues
        .filter((issue) => issue.path === at)
        .map(({ code, message, severity }) => ({ code, message, severity: severity ?? ('error' as const) }))

/** A box of the text at `field` of what is at `path`. */
function Box({
    of,
    held,
    at,
    path,
    issues,
    names,
    change
}: Pick<FormProps, 'at' | 'path' | 'issues' | 'names' | 'change'> & { of: BoxOf; held: Item }) {
    const { t } = useTranslation('build')
    const { canEdit } = useBuilder()

    return (
        <TemplateField
            label={t(of.label)}
            into={t(of.label)}
            oneLine={of.oneLine ?? false}
            context="card"
            names={names}
            disabled={!canEdit}
            value={asWritten(held[of.field])}
            problems={found(issues, `${at}.${of.field}`)}
            onChange={(typed) =>
                change([...path, of.field], typed === '' && of.optional ? undefined : typed, 'typing')
            }
        />
    )
}

/** Whether a problem is shown at a box of the block. */
function boxed({ kind, block, at }: FormProps) {
    const fields = (TEXTS[kind as BlockKind] ?? []).map(({ field }) => `${at}.${field}`)

    if (kind === 'facts' && isItemList(block.items)) {
        fields.push(...block.items.flatMap((_, i) => [`${at}.items[${i}].label`, `${at}.items[${i}].value`]))
    }
    if (kind === 'list') {
        fields.push(`${at}.title`, `${at}.item`, `${at}.maxItems`, `${at}.source`)
        if (Array.isArray(block.items)) fields.push(...block.items.map((_, i) => `${at}.items[${i}]`))
    }

    return new Set(fields)
}

/** The boxes of one block, and what is wrong with it that no box of it shows. */
export function BlockForm(props: FormProps) {
    const { t } = useTranslation('build')
    const { block, kind, at, issues, status, asking } = props
    const shown = boxed(props)
    const elsewhere = issues.filter(
        ({ path }) => (path === at || path?.startsWith(`${at}.`)) && !shown.has(path as string)
    )

    return (
        <>
            {!kind && <code className="cardblock__code">{JSON.stringify(block)}</code>}
            {kind === 'status' && !status && <p className="help">{t('cards.noStatus')}</p>}
            {(TEXTS[kind as BlockKind] ?? []).map((of) => (
                <Box key={of.field} {...props} of={of} held={block} />
            ))}
            {asking && isHowToApprove(block) && <p className="help">{t('cards.approveLineGoes')}</p>}
            {kind === 'facts' && <Facts {...props} />}
            {kind === 'list' && <Lines {...props} />}
            <Problems
                found={elsewhere.map(({ code, message, severity }) => ({
                    code,
                    message,
                    severity: severity ?? ('error' as const)
                }))}
            />
        </>
    )
}

/** A box ticked for what is left out where it is not. */
function Tick({
    label,
    held,
    field,
    path,
    change
}: Pick<FormProps, 'path' | 'change'> & { label: string; held: Item; field: string }) {
    const { canEdit } = useBuilder()

    return (
        <label className="check">
            <input
                type="checkbox"
                checked={held[field] === true}
                disabled={!canEdit}
                onChange={(event) => change([...path, field], event.target.checked || undefined)}
            />
            <span>{label}</span>
        </label>
    )
}

const Unreadable = () => {
    const { t } = useTranslation('build')

    return (
        <p role="alert" className="fault">
            <ErrorIcon />
            <span>{t('cards.rowsUnreadable')}</span>
        </p>
    )
}

/** The facts of a block: a label and a value each, in their order. */
function Facts(props: FormProps) {
    const { t } = useTranslation('build')
    const { canEdit } = useBuilder()
    const { block, at, path, change } = props
    const list = useRef<HTMLOListElement>(null)
    const add = useRef<HTMLButtonElement>(null)
    const order = useOrder(list)
    const rows = block.items === undefined ? [] : isItemList(block.items) ? block.items : undefined
    const items: Path = [...path, 'items']
    const move = (i: number, way: -1 | 1) => {
        const next = [...(rows as Item[])]
        const [row, other] = [next[i] as Item, next[i + way] as Item]
        next[i] = other
        next[i + way] = row
        change(items, next)
        order.moved(keyOf(row) as string, way, t('cards.fact', { position: i + 1 }), i + way + 1)
    }
    const remove = (i: number) => {
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove-row]') ?? [])]
            return left[Math.min(i, left.length - 1)] ?? add.current
        })
        change([...items, { key: keyOf(rows?.[i]) as string }], undefined)
    }

    return (
        <>
            <Tick {...props} held={block} field="includeReleaseFields" label={t('cards.releaseFields')} />
            {!rows ? (
                <Unreadable />
            ) : (
                <ol className="cardrows" ref={list}>
                    {rows.map((row, i) => {
                        const key = keyOf(row) as string
                        const name = t('cards.fact', { position: i + 1 })
                        const row_: Path = [...items, { key }]

                        return (
                            <li key={key} data-key={key} className="cardrow">
                                <fieldset className="cardblock__what">
                                    <legend className="help">{name}</legend>
                                    {(['label', 'value'] as const).map((field) => (
                                        <Box
                                            key={field}
                                            {...props}
                                            of={{
                                                field,
                                                label:
                                                    field === 'label' ? 'cards.factLabel' : 'cards.factValue',
                                                oneLine: true
                                            }}
                                            held={row}
                                            at={`${at}.items[${i}]`}
                                            path={row_}
                                        />
                                    ))}
                                    <Tick
                                        {...props}
                                        held={row}
                                        field="mono"
                                        path={row_}
                                        label={t('cards.mono')}
                                    />
                                </fieldset>
                                {canEdit && (
                                    <span className="cardrow__do edits">
                                        <OrderButtons
                                            name={name}
                                            first={i === 0}
                                            last={i === rows.length - 1}
                                            onMove={(way) => move(i, way)}
                                        />
                                        <Button
                                            size="s"
                                            variant="quiet"
                                            data-remove-row
                                            aria-label={t('cards.removeRow', { name })}
                                            onClick={() => remove(i)}
                                        >
                                            {t('cards.remove')}
                                        </Button>
                                    </span>
                                )}
                            </li>
                        )
                    })}
                </ol>
            )}
            {order.status}
            {canEdit && rows && rows.length < CARD_LIMITS.facts && (
                <Button
                    ref={add}
                    size="s"
                    className="edits"
                    onClick={() => change(items, [...rows, { label: '', value: '' }])}
                >
                    <PlusIcon />
                    {t('cards.addFact')}
                </Button>
            )}
        </>
    )
}

const SOURCES = {
    changes: 'cards.sourceChanges',
    authors: 'cards.sourceAuthors',
    approvals: 'cards.sourceApprovals',
    custom: 'cards.sourceCustom'
} as const

/** A list: where its lines come from, how each reads and how many are shown. */
function Lines(props: FormProps) {
    const { t } = useTranslation('build')
    const { canEdit } = useBuilder()
    const { block, at, path, issues, names, itemNames, ofRun, change } = props
    const source = textOf(block.source)
    const id = useId()
    const add = useRef<HTMLButtonElement>(null)
    // The lines written by hand, kept while another source is chosen: publishing takes them with no other.
    const held = useRef<unknown>(undefined)
    const lines = Array.isArray(block.items) ? block.items : undefined
    const list = useRef<HTMLOListElement>(null)
    const order = useOrder(list)
    const move = (i: number, way: -1 | 1) => {
        const next = [...(lines as unknown[])]
        next[i] = lines?.[i + way]
        next[i + way] = lines?.[i]
        change([...path, 'items'], next)
        order.moved(String(i + way), way, t('cards.line', { position: i + 1 }), i + way + 1)
    }
    const remove = (i: number) => {
        // After the list is drawn again: at its limit the button that adds is not there before.
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove-row]') ?? [])]
            return left[Math.min(i, left.length - 1)] ?? add.current
        })
        change([...path, 'items'], lines?.toSpliced(i, 1))
    }
    // Grant fills no pull requests, and only a run has decisions.
    const offered = (Object.keys(SOURCES) as Array<keyof typeof SOURCES>).filter(
        (each) => each !== 'approvals' || ofRun || source === each
    )
    const choose = (next: string) => {
        if (source === 'custom') held.current = block.items
        const items = next === 'custom' ? (block.items ?? held.current ?? ['']) : undefined

        // In one edit, so that the block is never a list of one kind with the lines of the other.
        const { source: _, items: __, ...rest } = block
        change(path, { ...rest, source: next, ...(items !== undefined && { items }) })
    }
    const entry = itemNames[source]
    const max = block.maxItems

    return (
        <>
            <div className="control">
                <label className="label" htmlFor={`${id}-source`}>
                    {t('cards.source')}
                </label>
                <select
                    id={`${id}-source`}
                    className="input"
                    value={source}
                    disabled={!canEdit}
                    onChange={(event) => choose(event.target.value)}
                >
                    {!(offered as string[]).includes(source) && (
                        <option value={source}>{source || asWritten(block.source)}</option>
                    )}
                    {offered.map((each) => (
                        <option key={each} value={each}>
                            {t(SOURCES[each])}
                        </option>
                    ))}
                </select>
                <Problems found={found(issues, `${at}.source`)} />
            </div>
            {source === 'custom' && (
                <>
                    {!lines ? (
                        <Unreadable />
                    ) : (
                        <ol className="cardrows" ref={list}>
                            {lines.map((line, i) => {
                                const name = t('cards.line', { position: i + 1 })

                                return (
                                    // biome-ignore lint/suspicious/noArrayIndexKey: lines go by where they are.
                                    <li key={i} data-key={i} className="cardrow">
                                        <div className="cardblock__what">
                                            <TemplateField
                                                label={name}
                                                into={name}
                                                oneLine
                                                context="card"
                                                names={names}
                                                disabled={!canEdit}
                                                value={asWritten(line)}
                                                problems={found(issues, `${at}.items[${i}]`)}
                                                onChange={(typed) =>
                                                    change([...path, 'items'], lines.with(i, typed), 'typing')
                                                }
                                            />
                                        </div>
                                        {canEdit && (
                                            <span className="cardrow__do edits">
                                                <OrderButtons
                                                    name={name}
                                                    first={i === 0}
                                                    last={i === lines.length - 1}
                                                    onMove={(way) => move(i, way)}
                                                />
                                                <Button
                                                    size="s"
                                                    variant="quiet"
                                                    data-remove-row
                                                    aria-label={t('cards.removeRow', { name })}
                                                    onClick={() => remove(i)}
                                                >
                                                    {t('cards.remove')}
                                                </Button>
                                            </span>
                                        )}
                                    </li>
                                )
                            })}
                        </ol>
                    )}
                    {order.status}
                    {canEdit && lines && lines.length < CARD_LIMITS.customItems && (
                        <Button
                            ref={add}
                            size="s"
                            className="edits"
                            onClick={() => change([...path, 'items'], [...lines, ''])}
                        >
                            <PlusIcon />
                            {t('cards.addLine')}
                        </Button>
                    )}
                </>
            )}
            <Box
                {...props}
                of={{ field: 'title', label: 'cards.listTitle', oneLine: true, optional: true }}
                held={block}
            />
            <Box
                {...props}
                of={{ field: 'item', label: 'cards.listItem', oneLine: true, optional: true }}
                held={block}
                names={
                    entry?.length && names.length ? [{ namespace: 'item', names: entry }, ...names] : names
                }
            />
            <div className="control">
                <label className="label" htmlFor={`${id}-max`}>
                    {t('cards.maxItems')}
                </label>
                <input
                    id={`${id}-max`}
                    className="input"
                    inputMode="numeric"
                    value={asWritten(max)}
                    placeholder={String(CARD_LIMITS.listItemsDefault)}
                    disabled={!canEdit}
                    aria-describedby={`${id}-max-help`}
                    onChange={(event) => {
                        const typed = event.target.value
                        const whole = /^\d{1,9}$/.test(typed)
                        change(
                            [...path, 'maxItems'],
                            typed === '' ? undefined : whole ? Number(typed) : typed,
                            'typing'
                        )
                    }}
                />
                <p className="help" id={`${id}-max-help`}>
                    {t('cards.maxItemsHelp', { max: CARD_LIMITS.listItemsMax })}
                </p>
                <Problems found={found(issues, `${at}.maxItems`)} />
            </div>
        </>
    )
}
