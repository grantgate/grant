// SPDX-License-Identifier: Apache-2.0
// Blocks top to bottom, added, ordered and removed: those of a card, and those a collapsible block holds.
// What is in each is the form's that is given.

import type { BlockKind, CardIssue, LinkKind } from '@grantgate/card-model'
import type { ConfigIssue } from '@grantgate/config-model'
import { Button, ErrorIcon, WarnIcon } from '@grantgate/ui'
import { type ReactNode, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { itemsAt } from '../card-facts.ts'
import { isObject, keyOf, type Path, type Step } from '../draft-document.ts'
import { textOf } from '../environment-facts.ts'
import { i18n } from '../i18n.ts'
import { useBuilder } from './configure.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'

type Item = Record<string, unknown>

/** What the kinds this page writes hold when new. */
const NEW_BLOCKS: Partial<Record<BlockKind, Item>> = {
    header: { type: 'header', title: '' },
    status: { type: 'status' },
    text: { type: 'text', text: '' },
    context: { type: 'context', text: '' },
    facts: { type: 'facts', items: [{ label: '', value: '' }] },
    list: { type: 'list', source: 'changes' },
    collapsible: { type: 'collapsible', title: '', blocks: [{ type: 'text', text: '' }] },
    image: { type: 'image', url: '', alt: '' },
    actions: { type: 'actions', items: 'auto' },
    links: { type: 'links', items: ['open_in_grant'] },
    divider: { type: 'divider' }
}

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

export const LINK_WORDS = {
    release_notes: 'cards.linkReleaseNotes',
    build_log: 'cards.linkBuildLog',
    run_log: 'cards.linkRunLog',
    open_in_grant: 'cards.linkOpen'
} as const satisfies Record<LinkKind, string>

export const kindOf = (block: unknown): BlockKind | undefined => {
    const type = isObject(block) ? block.type : undefined

    return typeof type === 'string' && Object.hasOwn(BLOCK_WORDS, type) ? (type as BlockKind) : undefined
}

/** A card's finding, with what names its sentence where the server's check named it. */
export type Told = Omit<CardIssue, 'words'> & { words?: ConfigIssue['words'] }

export const found = (issues: Told[], at: string) =>
    issues
        .filter((issue) => issue.path === at)
        .map(({ path: _, severity, ...issue }) => ({ ...issue, severity: severity ?? ('error' as const) }))

/** What a block says first, as written, for its line while it is closed. */
function saysOf(
    block: Item,
    /** The words for what a block only names: a link Grant knows, or an action of the project. */
    named: { link: (link: string) => string; action: (id: string) => string },
    comma: string
) {
    const own = [block.title, block.text, block.alt, block.url].map(textOf).find(Boolean)
    const items = Array.isArray(block.items) ? block.items : []
    // Without a text of its own, it is told by what it holds.
    const held = items.map((item) => {
        if (block.type === 'actions') return isObject(item) ? named.action(textOf(item.actionId)) : ''
        if (isObject(item)) return textOf(item.label)
        // A link Grant knows the address of is told by its name.
        if (block.type === 'links') return named.link(textOf(item))

        return block.type === 'list' ? textOf(item) : ''
    })

    return own ?? held.filter(Boolean).join(comma)
}

/** What a closed line has to tell of the block's problems: the worst of them. */
function worstOf(issues: Told[], at: string) {
    const under = issues.filter(({ path }) => path === at || path?.startsWith(`${at}.`))

    if (under.some(({ severity }) => severity !== 'warning')) return 'error'

    return under.length > 0 ? 'warning' : undefined
}

/** The first box of an open block, which a new one puts the keyboard in. */
const FIRST_BOX = ['textarea', 'select', 'input:not([type="checkbox"])']
    .map((box) => `.cardblock__form ${box}`)
    .join()

export interface ListProps {
    blocks: Item[]
    /** Where the list is, as its problems name it: `blocks`, or `blocks[2].blocks`. */
    at: string
    /** And in the draft. */
    path: Path
    kinds: readonly BlockKind[]
    max: number
    issues: Told[]
    change: (path: Path, value: unknown, how?: 'typing' | 'choice') => void
    form: (block: { block: Item; kind: BlockKind | undefined; at: string; path: Path }) => ReactNode
}

export function BlockList({ blocks, at, path, kinds, max, issues, change, form }: ListProps) {
    const { t } = useTranslation('build')
    const { document: draft, canEdit } = useBuilder()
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
    const named = {
        link: (link: string) => (Object.hasOwn(LINK_WORDS, link) ? t(LINK_WORDS[link as LinkKind]) : ''),
        action: (id: string) => {
            const action = itemsAt(draft, 'actions').find((each) => textOf(each.id) === id)

            return textOf(action?.label ?? action?.name) || id
        }
    }
    const word = (kind: BlockKind | undefined) => (kind ? t(BLOCK_WORDS[kind]) : t('cards.blockOther'))
    const move = (i: number, way: -1 | 1) => {
        const next = [...blocks]
        const [block, other] = [next[i] as Item, next[i + way] as Item]
        next[i] = other
        next[i + way] = block
        change(path, next)
        order.moved(keyOf(block) as string, way, word(kindOf(block)), i + way + 1)
    }
    const remove = (i: number) => {
        // The remove button that is in its place then, or in the last one's; the one that adds where none is left.
        order.focusNext(() => {
            const left = [
                ...(list.current?.querySelectorAll<HTMLElement>(':scope > li > [data-remove]') ?? [])
            ]
            return left[Math.min(i, left.length - 1)] ?? adding.current?.querySelector('summary')
        })
        change([...path, { key: keyOf(blocks[i]) as string } as Step], undefined)
    }
    const add = (kind: BlockKind) => {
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
        change(path, [...blocks, structuredClone(NEW_BLOCKS[kind])])
    }
    const offered = kinds.filter(
        // A card has one header (CARD-109).
        (kind) => NEW_BLOCKS[kind] && (kind !== 'header' || !blocks.some((block) => block.type === 'header'))
    )

    return (
        <>
            {order.status}
            <ol className="cardblocks" ref={list}>
                {blocks.map((block, i) => {
                    const key = keyOf(block) as string
                    const kind = kindOf(block)
                    const name = word(kind)
                    // Where it stands, by which two of a kind are told apart: one folded away also by where
                    // its section does.
                    const outer = /\[(\d+)\]/.exec(at)
                    const place = outer ? `${Number(outer[1]) + 1}.${i + 1}` : `${i + 1}`
                    const twin = outer !== null || blocks.filter((each) => kindOf(each) === kind).length > 1
                    const worst = worstOf(issues, `${at}[${i}]`)
                    const Mark = worst === 'warning' ? WarnIcon : ErrorIcon
                    // A divider has nothing to open, unless something is wrong with it.
                    const opens = kind !== 'divider' || worst !== undefined
                    const line = (
                        <>
                            <span className="name">{name}</span>{' '}
                            <span className="cardblock__says">
                                {block.type === 'actions' && block.items === 'auto'
                                    ? t('cards.buttonsAuto')
                                    : saysOf(block, named, t('list.comma'))}
                            </span>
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
                                    name={twin ? t('cards.blockAt', { name, position: place }) : name}
                                    first={i === 0}
                                    last={i === blocks.length - 1}
                                    onMove={(way) => move(i, way)}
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
                                        {t('cards.blockAt', { name, position: place })}
                                    </legend>
                                    {form({ block, kind, at: `${at}[${i}]`, path: [...path, { key }] })}
                                </fieldset>
                            </div>
                            {canEdit && (
                                <Button
                                    size="s"
                                    variant="quiet"
                                    className="edits"
                                    data-remove
                                    aria-label={t('cards.removeBlockLabel', { name, position: place })}
                                    onClick={() => remove(i)}
                                >
                                    {t('cards.remove')}
                                </Button>
                            )}
                        </li>
                    )
                })}
            </ol>
            <Problems found={found(issues, at)} />
            {canEdit && blocks.length < max && (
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
        </>
    )
}
