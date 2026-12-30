// SPDX-License-Identifier: Apache-2.0
// The form of one block of a card: its boxes, each with the names it can be made of and what is wrong in it.
// A text a block can be without is taken out once emptied; what no box shows is said under the block.

import {
    type BlockKind,
    CARD_LIMITS,
    type CardIssue,
    CHILD_KINDS,
    isHowToApprove,
    LINK_KINDS,
    LIST_SOURCES,
    type ListSource
} from '@grantgate/card-model'
import { Button, ErrorIcon, PlusIcon } from '@grantgate/ui'
import { useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { itemsAt } from '../card-facts.ts'
import { inOrder, runsIn } from '../card-sample.ts'
import { isItemList, isObject, keyOf, type Path } from '../draft-document.ts'
import { asWritten, textOf } from '../environment-facts.ts'
import { BlockList, found, LINK_WORDS } from './card-list.tsx'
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
    /** Whether Grant puts buttons on the message. */
    buttoned: boolean
    /** Of the sample's card: null where the message has none. */
    status: unknown
    /** Whether the message is the one that asks for an approval. */
    asking: boolean
    /** Whether the card has buttons to approve or reject. */
    decides: boolean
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
        | 'cards.foldedTitle'
    oneLine?: boolean
    optional?: boolean
}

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
    if (kind === 'actions' && isItemList(block.items)) {
        fields.push(
            ...block.items.flatMap((_, i) =>
                ['', '.actionId', '.environmentId'].map((field) => `${at}.items[${i}]${field}`)
            )
        )
    }
    if (kind === 'collapsible') fields.push(`${at}.title`, `${at}.countSource`, `${at}.preview`)
    if (kind === 'links' && Array.isArray(block.items)) {
        fields.push(
            ...block.items.flatMap((_, i) =>
                ['', '.label', '.url'].map((field) => `${at}.items[${i}]${field}`)
            )
        )
    }

    return new Set(fields)
}

/** The boxes of one block, and what is wrong with it that no box of it shows. */
export function BlockForm(props: FormProps) {
    const { t } = useTranslation('build')
    const { block, kind, at, issues, status, asking, decides } = props
    const shown = boxed(props)
    // What a collapsible block holds says its own.
    const inner = kind === 'collapsible' ? `${at}.blocks` : undefined
    const elsewhere = issues.filter(
        ({ path }) =>
            (path === at || path?.startsWith(`${at}.`)) &&
            !shown.has(path as string) &&
            !(inner && path?.startsWith(inner))
    )

    return (
        <>
            {!kind && <code className="cardblock__code">{JSON.stringify(block)}</code>}
            {kind === 'status' && !status && <p className="help">{t('cards.noStatus')}</p>}
            {(TEXTS[kind as BlockKind] ?? []).map((of) => (
                <Box key={of.field} {...props} of={of} held={block} />
            ))}
            {asking && isHowToApprove(block) && (
                <p className="help">{t(decides ? 'cards.approveLineGoes' : 'cards.approveLineNoButtons')}</p>
            )}
            {kind === 'facts' && <Facts {...props} />}
            {kind === 'list' && <Lines {...props} />}
            {kind === 'collapsible' && <Folded {...props} />}
            {kind === 'links' && <Links {...props} />}
            {kind === 'actions' && <Buttons {...props} />}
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

const SOURCES: Record<ListSource, `cards.source${string}`> = {
    changes: 'cards.sourceChanges',
    authors: 'cards.sourceAuthors',
    pullRequests: 'cards.sourcePullRequests',
    approvals: 'cards.sourceApprovals',
    custom: 'cards.sourceCustom'
}

/** Grant fills no pull requests, and only a run has decisions: offered only where there is something. */
const filled = (ofRun: boolean, source: ListSource) =>
    source !== 'pullRequests' && (source !== 'approvals' || ofRun)

/** A choice among what is offered, and whatever else is written, as it is. */
function Choice({
    label,
    value,
    written,
    options,
    problems,
    onChange
}: {
    label: string
    value: string
    /** What the draft holds, shown where it is none of the options. */
    written: unknown
    options: ReadonlyArray<readonly [value: string, label: string]>
    problems?: ReturnType<typeof found>
    onChange: (value: string) => void
}) {
    const { canEdit } = useBuilder()
    const id = useId()

    return (
        <div className="control">
            <label className="label" htmlFor={id}>
                {label}
            </label>
            <select
                id={id}
                className="input"
                value={value}
                disabled={!canEdit}
                onChange={(event) => onChange(event.target.value)}
            >
                {!options.some(([each]) => each === value) && (
                    <option value={value}>{asWritten(written)}</option>
                )}
                {options.map(([each, words]) => (
                    <option key={each} value={each}>
                        {words}
                    </option>
                ))}
            </select>
            {problems && <Problems found={problems} />}
        </div>
    )
}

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
    const offered = LIST_SOURCES.filter((each) => filled(ofRun, each) || source === each)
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
            <Choice
                label={t('cards.source')}
                value={source}
                written={block.source}
                options={offered.map((each) => [each, t(SOURCES[each] as 'cards.sourceChanges')])}
                problems={found(issues, `${at}.source`)}
                onChange={choose}
            />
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

/** A block that opens: its title, what it counts and shows before it is opened, and the blocks in it. */
function Folded(props: FormProps) {
    const { t } = useTranslation('build')
    const { block, at, path, issues, ofRun, change } = props
    const counted = block.countSource === undefined ? '' : textOf(block.countSource)
    // What is written by hand is not counted.
    const sources = LIST_SOURCES.filter(
        (each) => (each !== 'custom' && filled(ofRun, each)) || counted === each
    )
    const blocks = block.blocks === undefined ? [] : isItemList(block.blocks) ? block.blocks : undefined

    return (
        <>
            <Box {...props} of={{ field: 'title', label: 'cards.foldedTitle', oneLine: true }} held={block} />
            <Choice
                label={t('cards.counted')}
                value={counted}
                written={block.countSource}
                options={[
                    ['', t('cards.countedNone')],
                    ...sources.map((each) => [each, t(SOURCES[each] as 'cards.sourceChanges')] as const)
                ]}
                problems={found(issues, `${at}.countSource`)}
                onChange={(next) => change([...path, 'countSource'], next || undefined)}
            />
            <Choice
                label={t('cards.preview')}
                // Anything but a number stands as it is written, and choosing the number then writes one.
                value={
                    block.preview === undefined
                        ? '0'
                        : typeof block.preview === 'number'
                          ? String(block.preview)
                          : 'written'
                }
                written={typeof block.preview === 'number' ? block.preview : JSON.stringify(block.preview)}
                options={Array.from({ length: CARD_LIMITS.collapsiblePreview + 1 }, (_, i) => [
                    `${i}`,
                    `${i}`
                ])}
                problems={found(issues, `${at}.preview`)}
                onChange={(next) => change([...path, 'preview'], Number(next) || undefined)}
            />
            {!blocks ? (
                <Unreadable />
            ) : (
                <BlockList
                    blocks={blocks}
                    at={`${at}.blocks`}
                    path={[...path, 'blocks']}
                    kinds={CHILD_KINDS}
                    max={CARD_LIMITS.collapsibleChildren}
                    issues={issues}
                    change={change}
                    form={(child) => <BlockForm {...props} {...child} />}
                />
            )}
        </>
    )
}

/** The links of a block, in their order: each one Grant knows the address of, or one written here. */
function Links(props: FormProps) {
    const { t } = useTranslation('build')
    const { canEdit } = useBuilder()
    const { block, at, path, issues, names, ofRun, change } = props
    const list = useRef<HTMLOListElement>(null)
    const add = useRef<HTMLButtonElement>(null)
    const order = useOrder(list)
    // By row, a link written here that something else was chosen in the place of.
    const held = useRef<unknown[]>([])
    const rows = block.items === undefined ? [] : Array.isArray(block.items) ? block.items : undefined
    const items: Path = [...path, 'items']

    if (!rows) return <Unreadable />

    // Only a run has a log of its own.
    const offered = LINK_KINDS.filter((kind) => kind !== 'run_log' || ofRun)
    const set = (i: number, row: unknown, how: 'typing' | 'choice' = 'choice') =>
        change(items, rows.with(i, row), how)
    const move = (i: number, way: -1 | 1) => {
        const next = [...rows]
        next[i] = rows[i + way]
        next[i + way] = rows[i]
        const kept = held.current
        ;[kept[i], kept[i + way]] = [kept[i + way], kept[i]]
        change(items, next)
        order.moved(String(i + way), way, t('cards.link', { position: i + 1 }), i + way + 1)
    }
    const remove = (i: number) => {
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove-row]') ?? [])]
            return left[Math.min(i, left.length - 1)] ?? add.current
        })
        held.current.splice(i, 1)
        change(items, rows.toSpliced(i, 1))
    }

    return (
        <>
            <ol className="cardrows" ref={list}>
                {rows.map((row, i) => {
                    const name = t('cards.link', { position: i + 1 })
                    const own = isObject(row) ? row : undefined
                    const value = own ? 'own' : textOf(row)

                    return (
                        // biome-ignore lint/suspicious/noArrayIndexKey: links go by where they are.
                        <li key={i} data-key={i} className="cardrow">
                            <fieldset className="cardblock__what">
                                {/* Two links of one’s own have boxes of the same names. */}
                                <legend className="sr-only">{name}</legend>
                                <Choice
                                    label={name}
                                    value={value}
                                    written={row}
                                    options={[
                                        ...LINK_KINDS.filter(
                                            (kind) => offered.includes(kind) || kind === value
                                        ).map((kind) => [kind, t(LINK_WORDS[kind])] as const),
                                        ['own', t('cards.linkOwn')]
                                    ]}
                                    problems={found(issues, `${at}.items[${i}]`)}
                                    onChange={(next) => {
                                        if (own) held.current[i] = own
                                        set(
                                            i,
                                            next === 'own'
                                                ? (held.current[i] ?? { label: '', url: '' })
                                                : next
                                        )
                                    }}
                                />
                                {own &&
                                    (['label', 'url'] as const).map((field) => (
                                        <TemplateField
                                            key={field}
                                            label={t(field === 'label' ? 'cards.linkLabel' : 'cards.linkUrl')}
                                            into={name}
                                            oneLine
                                            context="card"
                                            names={names}
                                            disabled={!canEdit}
                                            value={asWritten(own[field])}
                                            problems={found(issues, `${at}.items[${i}].${field}`)}
                                            onChange={(typed) => set(i, { ...own, [field]: typed }, 'typing')}
                                        />
                                    ))}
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
            {order.status}
            {canEdit && rows.length < CARD_LIMITS.links && (
                <Button
                    ref={add}
                    size="s"
                    className="edits"
                    onClick={() =>
                        change(items, [
                            ...rows,
                            offered.find((kind) => !rows.includes(kind)) ?? { label: '', url: '' }
                        ])
                    }
                >
                    <PlusIcon />
                    {t('cards.addLink')}
                </Button>
            )}
        </>
    )
}

/** The buttons of a block: those the rules offer, or ones chosen here. */
function Buttons(props: FormProps) {
    const { t } = useTranslation('build')
    const { document: draft, canEdit } = useBuilder()
    const { block, at, path, issues, buttoned, change } = props
    const list = useRef<HTMLOListElement>(null)
    const add = useRef<HTMLButtonElement>(null)
    const order = useOrder(list)
    // Those chosen by hand, kept while the rules' are chosen in their place.
    const held = useRef<unknown>(undefined)
    // The environment each row had for each action it has been of: passing over an action loses nothing.
    const chosenFor = useRef(new Map<string, Map<string, unknown>>())
    const rows = isItemList(block.items) ? block.items : undefined
    const items: Path = [...path, 'items']
    const actions = inOrder(itemsAt(draft, 'actions')).filter((action) => textOf(action.id) !== '')
    const environments = inOrder(itemsAt(draft, 'environments'))
    const actionOf = (id: unknown) => actions.find((action) => action.id === id)
    const named = (item: Item, id: unknown) => textOf(item.label ?? item.name) || textOf(id)
    const first = textOf(actions[0]?.id)
    // A new one names no environment: where its action runs in several, the person picks.
    const button = () => ({ op: 'run', actionId: first })

    if (!buttoned) {
        return (
            <>
                <p className="help">{t('cards.noButtons')}</p>
                {block.items !== 'auto' && <code className="cardblock__code">{JSON.stringify(block)}</code>}
            </>
        )
    }

    const move = (i: number, way: -1 | 1) => {
        const next = [...(rows as Item[])]
        const [row, other] = [next[i] as Item, next[i + way] as Item]
        next[i] = other
        next[i + way] = row
        change(items, next)
        order.moved(keyOf(row) as string, way, t('cards.button', { position: i + 1 }), i + way + 1)
    }
    const remove = (i: number) => {
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove-row]') ?? [])]
            return left[Math.min(i, left.length - 1)] ?? add.current
        })
        change([...items, { key: keyOf(rows?.[i]) as string }], undefined)
    }
    const chosen = block.items === 'auto' ? 'auto' : 'list'

    return (
        <>
            <Choice
                label={t('cards.whichButtons')}
                value={chosen}
                written={chosen}
                options={[
                    ['auto', t('cards.buttonsAuto')],
                    ...(first || rows ? [['list', t('cards.buttonsChosen')] as const] : [])
                ]}
                onChange={(next) => {
                    if (next === 'auto') held.current = block.items
                    change(items, next === 'auto' ? 'auto' : (held.current ?? [button()]))
                }}
            />
            {chosen === 'list' && !rows && <Unreadable />}
            {rows && (
                <ol className="cardrows" ref={list}>
                    {rows.map((row, i) => {
                        const key = keyOf(row) as string
                        const name = t('cards.button', { position: i + 1 })
                        const action = actionOf(row.actionId)
                        const places = action ? runsIn(action) : []
                        const where = `${at}.items[${i}]`
                        const set = (next: Item) => change([...items, { key }], next)
                        // Where no environment is named for an action of several, that is said at its box.
                        const said = found(issues, where)
                        const unnamed =
                            places.length > 1 && row.environmentId === undefined
                                ? said.filter(({ code }) => code === 'CARD-110')
                                : []

                        return (
                            <li key={key} data-key={key} className="cardrow">
                                <fieldset className="cardblock__what">
                                    <legend className="help">{name}</legend>
                                    <Choice
                                        label={t('cards.buttonAction')}
                                        value={textOf(row.actionId)}
                                        written={row.actionId}
                                        options={actions.map((each) => [
                                            textOf(each.id),
                                            named(each, each.id)
                                        ])}
                                        problems={found(issues, `${where}.actionId`)}
                                        // No environment is filled in that was not picked for that action.
                                        onChange={(next) => {
                                            const { environmentId, actionId: _, ...rest } = row
                                            const had = chosenFor.current.get(key) ?? new Map()
                                            chosenFor.current.set(key, had)
                                            had.set(textOf(row.actionId), environmentId)
                                            const back = had.get(next)
                                            set({
                                                ...rest,
                                                actionId: next,
                                                ...(back !== undefined && { environmentId: back })
                                            })
                                        }}
                                    />
                                    {(places.length > 1 || row.environmentId !== undefined) && (
                                        <Choice
                                            label={t('cards.buttonEnvironment')}
                                            value={textOf(row.environmentId)}
                                            written={row.environmentId}
                                            options={[
                                                ['', t('cards.buttonPick')],
                                                ...environments
                                                    .filter((each) => places.includes(each.id))
                                                    .map(
                                                        (each) =>
                                                            [textOf(each.id), named(each, each.id)] as const
                                                    )
                                            ]}
                                            problems={[
                                                ...found(issues, `${where}.environmentId`),
                                                ...unnamed
                                            ]}
                                            onChange={(next) => {
                                                const { environmentId: _, ...rest } = row
                                                set(next ? { ...rest, environmentId: next } : rest)
                                            }}
                                        />
                                    )}
                                    <Problems found={said.filter((each) => !unnamed.includes(each))} />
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
            {canEdit && rows && first && rows.length < CARD_LIMITS.chosenButtons && (
                <Button
                    ref={add}
                    size="s"
                    className="edits"
                    onClick={() => change(items, [...rows, button()])}
                >
                    <PlusIcon />
                    {t('cards.addButton')}
                </Button>
            )}
        </>
    )
}
