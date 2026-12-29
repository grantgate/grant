// SPDX-License-Identifier: Apache-2.0
// The blocks of a card of the project's own, top to bottom (04 §12.1): added, ordered, removed and written.
// What a block may hold and what is wrong with it is `card-model`'s to say. A block this page cannot show is
// kept and can be moved or removed.

import {
    type BlockKind,
    CARD_LIMITS,
    type CardIssue,
    isHowToApprove,
    validateCardTemplate
} from '@grantgate/card-model'
import { Button, ErrorIcon, WarnIcon } from '@grantgate/ui'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { itemsAt, type PostedEvent } from '../card-facts.ts'
import { cardNames } from '../card-names.ts'
import { type Sampled, sampleInput } from '../card-sample.ts'
import { isItemList, isObject, keyOf, type Path, type Step } from '../draft-document.ts'
import type { DraftWord } from '../draft-saver.ts'
import { asWritten, textOf } from '../environment-facts.ts'
import { i18n } from '../i18n.ts'
import { useBuilder } from './configure.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { type Names, TemplateField } from './template-field.tsx'

type Item = Record<string, unknown>

/** The kinds this page writes, each with what a new one holds. */
const NEW_BLOCKS = {
    header: { type: 'header', title: '' },
    status: { type: 'status' },
    text: { type: 'text', text: '' },
    context: { type: 'context', text: '' },
    divider: { type: 'divider' }
} as const

export const BLOCK_WORDS = {
    header: 'cards.blockHeader',
    status: 'cards.blockStatus',
    text: 'cards.blockText',
    facts: 'cards.blockFacts',
    list: 'cards.blockList',
    collapsible: 'cards.blockCollapsible',
    divider: 'cards.blockDivider',
    image: 'cards.blockImage',
    context: 'cards.blockContext',
    actions: 'cards.blockActions',
    links: 'cards.blockLinks'
} as const satisfies Record<BlockKind, string>

/** The text boxes of a kind: the field, its label, and whether a block of the kind can be without it. */
const TEXTS = {
    header: [
        { field: 'title', label: 'cards.title_', oneLine: true },
        { field: 'subtitle', label: 'cards.subtitle', oneLine: true, optional: true }
    ],
    status: [{ field: 'text', label: 'cards.besideStatus', oneLine: true, optional: true }],
    text: [{ field: 'text', label: 'cards.blockText' }],
    context: [{ field: 'text', label: 'cards.blockContext' }]
} as const

const kindOf = (block: unknown): BlockKind | undefined => {
    const type = isObject(block) ? block.type : undefined

    return typeof type === 'string' && Object.hasOwn(BLOCK_WORDS, type) ? (type as BlockKind) : undefined
}

/** What a block says first, as written, for its line while it is closed. */
function saysOf(block: Item, comma: string) {
    const own = [block.title, block.text, block.alt, block.url].map(textOf).find(Boolean)
    const items = Array.isArray(block.items) ? block.items : []
    // Without a text of its own, it is told by what it holds.
    const held = items.map((item) => textOf(isObject(item) ? item.label : block.type === 'list' ? item : ''))

    return own ?? held.filter(Boolean).join(comma)
}

/** What a closed line has to tell of the block's problems: the worst of them. */
function worstOf(issues: CardIssue[], at: string) {
    const under = issues.filter(({ path }) => path === at || path?.startsWith(`${at}.`))

    if (under.some(({ severity }) => severity !== 'warning')) return 'error'

    return under.length > 0 ? 'warning' : undefined
}

/** Between the blocks and the card, one of which is under the other on a small screen. */
export function jumpTo(id: 'card-seen' | 'card-blocks') {
    const part = window.document.getElementById(id)
    part?.scrollIntoView?.({ block: 'start' })
    part?.focus()
}

/** The first box of an open block, which a new one puts the keyboard in. */
const FIRST_BOX = ['textarea', 'select', 'input:not([type="checkbox"])']
    .map((box) => `.cardblock__form ${box}`)
    .join()

export function CardBlocks({
    card,
    sampled
}: {
    /** The card of the project that is shown, which this changes. */
    card: Item
    /** What its preview is drawn for, by which the names on offer are told. */
    sampled: Omit<Sampled, 'card' | 'baseUrl' | 'now' | 'release'>
}) {
    const { t } = useTranslation('build')
    const { document: draft, edit, canEdit } = useBuilder()
    const [refused, setRefused] = useState<DraftWord>()
    const [now] = useState(() => new Date())
    const list = useRef<HTMLOListElement>(null)
    const adding = useRef<HTMLDetailsElement>(null)
    const order = useOrder(list)
    const id = useId()
    // By the blocks' keys, so that one moved stays as it was.
    const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
    const toggle = (key: string) =>
        setOpen((was) => {
            const next = new Set(was)
            if (!next.delete(key)) next.add(key)
            return next
        })
    const event = sampled.event as PostedEvent
    const blocks = isItemList(card.blocks) ? card.blocks : undefined
    const path: Path = ['cards', { key: keyOf(card) as string }, 'blocks']
    const change = (at: Path, value: unknown, how: 'typing' | 'choice' = 'choice') => {
        setRefused(edit(at, value, how))
    }

    if (!blocks) {
        return (
            <p role="alert" className="fault">
                <ErrorIcon />
                <span>{t('cards.blocksUnreadable')}</span>
            </p>
        )
    }

    const actions = itemsAt(draft, 'actions')
    const issues = validateCardTemplate(
        { event, blocks },
        {
            actions: actions.map((action) => textOf(action.id)),
            environments: itemsAt(draft, 'environments').map((each) => textOf(each.id))
        }
    )
    // What a card of this message is drawn from, by which the names on offer are told.
    const sample = sampleInput({ ...sampled, baseUrl: window.location.origin, now })
    const names = canEdit ? cardNames(sample.context) : []
    const move = (at: number, way: -1 | 1) => {
        const next = [...blocks]
        const [block, other] = [next[at] as Item, next[at + way] as Item]
        next[at] = other
        next[at + way] = block
        change(path, next)
        const kind = kindOf(block)
        order.moved(
            keyOf(block) as string,
            way,
            kind ? t(BLOCK_WORDS[kind]) : t('cards.blockOther'),
            at + way + 1
        )
    }
    const remove = (at: number) => {
        // The remove button that is in its place then, or in the last one's; the one that adds where none is left.
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? adding.current?.querySelector('summary')
        })
        change([...path, { key: keyOf(blocks[at]) as string } as Step], undefined)
    }
    const add = (kind: keyof typeof NEW_BLOCKS) => {
        if (adding.current) adding.current.open = false
        // Drawn closed first: a new one opens by itself, and takes the keyboard once it has.
        order.focusNext(() => {
            const last = list.current?.lastElementChild
            const key = last?.getAttribute('data-key')
            if (!key || list.current?.children.length === blocks.length) return null
            setOpen((was) => new Set(was).add(key))
            // Never its Remove, where one more Enter would take it away again.
            order.focusNext(
                () =>
                    last?.querySelector<HTMLElement>(FIRST_BOX) ??
                    last?.querySelector<HTMLElement>('.cardblock__line')
            )
            return null
        })
        change(path, [...blocks, { ...NEW_BLOCKS[kind] }])
    }
    const offered = (Object.keys(NEW_BLOCKS) as Array<keyof typeof NEW_BLOCKS>).filter(
        // A card has one header (CARD-109).
        (kind) => kind !== 'header' || !blocks.some((block) => block.type === 'header')
    )

    return (
        <section aria-labelledby="card-blocks" className="space-y-4">
            <h3 className="h" id="card-blocks" tabIndex={-1}>
                {t('cards.blocks')}
            </h3>
            <button type="button" className="cardjump" onClick={() => jumpTo('card-seen')}>
                {t('cards.toSeen')}
            </button>
            {order.status}
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            <ol className="cardblocks" ref={list}>
                {blocks.map((block, at) => {
                    const key = keyOf(block) as string
                    const kind = kindOf(block)
                    const name = kind ? t(BLOCK_WORDS[kind]) : t('cards.blockOther')
                    const worst = worstOf(issues, `blocks[${at}]`)
                    const Mark = worst === 'warning' ? WarnIcon : ErrorIcon
                    // A divider has nothing to open, unless something is wrong with it.
                    const opens = kind !== 'divider' || worst !== undefined
                    const line = (
                        <>
                            <span className="name">{name}</span>{' '}
                            <span className="cardblock__says">{saysOf(block, t('list.comma'))}</span>
                            {worst && (
                                <span className={worst === 'error' ? 'fault' : 'fault fault--care'}>
                                    <Mark />
                                    <span className="sr-only">
                                        {i18n.t(
                                            worst === 'error'
                                                ? 'errors:problems.error'
                                                : 'errors:problems.warning'
                                        )}
                                    </span>
                                </span>
                            )}
                        </>
                    )

                    return (
                        <li key={key} data-key={key} className="cardblock">
                            {canEdit && (
                                <OrderButtons
                                    name={name}
                                    first={at === 0}
                                    last={at === blocks.length - 1}
                                    onMove={(way) => move(at, way)}
                                />
                            )}
                            <div className="cardblock__what">
                                {opens ? (
                                    <button
                                        type="button"
                                        className="cardblock__line"
                                        aria-expanded={open.has(key)}
                                        aria-controls={`${id}${key}`}
                                        onClick={() => toggle(key)}
                                    >
                                        {line}
                                    </button>
                                ) : (
                                    <p className="cardblock__line" tabIndex={-1}>
                                        {line}
                                    </p>
                                )}
                                {/* Kept while closed, with what its boxes hold on to. */}
                                <fieldset
                                    id={`${id}${key}`}
                                    className="cardblock__form"
                                    hidden={!(opens && open.has(key))}
                                >
                                    {/* Two blocks of a kind have boxes of the same names. */}
                                    <legend className="sr-only">
                                        {t('cards.blockAt', { name, position: at + 1 })}
                                    </legend>
                                    <Block
                                        block={block}
                                        kind={kind}
                                        at={`blocks[${at}]`}
                                        path={[...path, { key }]}
                                        issues={issues}
                                        names={names}
                                        status={sample.status}
                                        asking={event === 'run.awaiting_approval'}
                                        change={change}
                                    />
                                </fieldset>
                            </div>
                            {canEdit && (
                                <Button
                                    size="s"
                                    variant="quiet"
                                    className="edits"
                                    data-remove
                                    aria-label={t('cards.removeBlockLabel', { name, position: at + 1 })}
                                    onClick={() => remove(at)}
                                >
                                    {t('cards.remove')}
                                </Button>
                            )}
                        </li>
                    )
                })}
            </ol>
            <Problems found={found(issues, 'blocks')} />
            {canEdit && blocks.length < CARD_LIMITS.blocks && (
                <details className="names edits" ref={adding}>
                    <summary>{t('cards.addBlock')}</summary>
                    <div className="names__list">
                        <p className="help">{t('cards.addHelp')}</p>
                        <fieldset>
                            {offered.map((kind) => (
                                <Button key={kind} size="s" variant="quiet" onClick={() => add(kind)}>
                                    {t(BLOCK_WORDS[kind])}
                                </Button>
                            ))}
                        </fieldset>
                    </div>
                </details>
            )}
        </section>
    )
}

/** What is wrong exactly at a path, as a box takes it. */
const found = (issues: CardIssue[], at: string) =>
    issues
        .filter((issue) => issue.path === at)
        .map(({ code, message, severity }) => ({ code, message, severity: severity ?? ('error' as const) }))

/** The boxes of one block, and what is wrong with it that no box of it shows. */
function Block({
    block,
    kind,
    at,
    path,
    issues,
    names,
    status,
    asking,
    change
}: {
    block: Item
    kind: BlockKind | undefined
    at: string
    path: Path
    issues: CardIssue[]
    names: Names
    /** Of the sample's card: null where the message has none. */
    status: unknown
    /** Whether the message is the one that asks for an approval. */
    asking: boolean
    change: (path: Path, value: unknown, how?: 'typing' | 'choice') => void
}) {
    const { t } = useTranslation('build')
    const { canEdit } = useBuilder()
    const texts = kind && Object.hasOwn(TEXTS, kind) ? TEXTS[kind as keyof typeof TEXTS] : []
    const boxed = texts.map(({ field }) => `${at}.${field}`)
    const elsewhere = issues.filter(
        ({ path: where }) => (where === at || where?.startsWith(`${at}.`)) && !boxed.includes(where as string)
    )

    return (
        <>
            {!kind && <code className="cardblock__code">{JSON.stringify(block)}</code>}
            {kind === 'status' && !status && <p className="help">{t('cards.noStatus')}</p>}
            {texts.map((text) => {
                const written = block[text.field]

                return (
                    <TemplateField
                        key={text.field}
                        label={t(text.label)}
                        into={t(text.label)}
                        oneLine={'oneLine' in text}
                        context="card"
                        names={names}
                        disabled={!canEdit}
                        value={asWritten(written)}
                        problems={found(issues, `${at}.${text.field}`)}
                        // Emptied, what a block can be without is taken out of it.
                        onChange={(typed) =>
                            change(
                                [...path, text.field],
                                typed === '' && 'optional' in text ? undefined : typed,
                                'typing'
                            )
                        }
                    />
                )
            })}
            {asking && isHowToApprove(block) && <p className="help">{t('cards.approveLineGoes')}</p>}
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
