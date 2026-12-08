// SPDX-License-Identifier: Apache-2.0
// renderCard (.plan/08 §1.4, §4, §6): a card template and the event's context become a platform-neutral
// CardDocument. Empty values drop what they belong to (D-08.1), a value that cannot be rendered becomes
// "—" with a warning, and nothing here can make the whole card fail (08 §1.3).

import type { RunStatus } from '@grantgate/config-model'
import { parseTemplate, render, stringify } from '@grantgate/expression'
import { strings } from './i18n.ts'
import { type Piece, plain, plainText, richText, sanitizeValue, truncate, truncateRich } from './text.ts'
import type {
    ActionItem,
    BlockTemplate,
    CardDocument,
    CardIssue,
    CardTemplate,
    ListSource,
    Locale,
    RenderedBlock,
    RenderedButton,
    RenderedChild,
    RenderedFact,
    RenderedLink,
    RichText
} from './types.ts'

/** Per-value limits in graphemes (08 §12.1). */
export const VALUE_LIMITS = {
    header: 150,
    status: 200,
    text: 2000,
    factLabel: 40,
    factValue: 200,
    listItem: 200,
    context: 300,
    buttonLabel: 30,
    linkLabel: 75
} as const

/** Card-wide limits (08 §4.1, D-08.12, D-08.14). */
export const CARD_LIMITS = {
    blocks: 30,
    facts: 10,
    interactiveButtons: 5,
    links: 5,
    listItemsDefault: 10,
    listItemsMax: 50,
    customItems: 20,
    collapsibleChildren: 5,
    collapsiblePreview: 3
} as const

export interface Change {
    sha: string
    shortSha: string
    message: string
    author?: string
    pr?: number
}

export interface Author {
    name: string
    email?: string
    commits: number
}

export interface PullRequest {
    number: number
    title: string
    url?: string
    author?: string
}

export interface Approval {
    name: string
    email?: string
    decision: string
    at: string
}

export interface CardInput {
    cardKey: string
    rev: number
    locale?: Locale
    /** For dates in templates and lists; the channel's time zone (D-07.11). */
    timezone?: string
    /** The `card` context namespaces (08 §6.1–§6.2): event, project, release, run, approval… */
    context: Record<string, unknown>
    lists?: {
        changes?: Change[]
        authors?: Author[]
        pullRequests?: PullRequest[]
        approvals?: Approval[]
    }
    /** Release custom fields with `showOnCard`, in release-type order (08 §4.5). */
    releaseFields?: Array<{ label: string; value: string; mono?: boolean }>
    status?: RunStatus | null
    /** Buttons computed by core: availability, rules and guards are decided there (08 §4.9). */
    buttons?: {
        auto?: RenderedButton[]
        resolve?: (item: ActionItem) => RenderedButton | undefined
    }
    urls: { openInGrant: string; releaseNotes?: string; buildLog?: string; runLog?: string }
}

const HTTPS = /^https:\/\/[^\s<>"]+$/i

interface State {
    input: CardInput
    locale: Locale
    warnings: CardIssue[]
}

/** A template as pieces: the builder's text, and each interpolated value as plain text. */
function pieces(
    source: string,
    state: State,
    path: string,
    extra: Record<string, unknown> = {}
): Piece[] | undefined {
    const { ast } = parseTemplate(source)
    const fail = () => {
        state.warnings.push({
            code: 'CARD-208',
            message: 'A value could not be rendered and was replaced with "—"',
            path
        })
        return [{ text: '—', value: true }]
    }

    if (!ast) {
        return fail()
    }

    const activation = { ...state.input.context, ...extra }
    const out: Piece[] = []

    for (const part of ast.parts) {
        if (part.kind === 'text') {
            out.push({ text: part.value, value: false })
            continue
        }

        const { value, error } = render(source.slice(part.range.start, part.range.end), activation, {
            context: 'card',
            target: 'text',
            timezone: state.input.timezone ?? 'UTC',
            strict: false
        })

        if (error) {
            return fail()
        }

        const text =
            typeof value === 'string'
                ? value
                : value === null || value === undefined
                  ? ''
                  : stringify(value as never)

        out.push({ text: sanitizeValue(text), value: true })
    }

    return out
}

/** Plain text (headers, labels, fact values): markdown-lite does not apply. */
function text(
    source: string | undefined,
    state: State,
    path: string,
    limit: number,
    extra?: Record<string, unknown>
) {
    if (source === undefined) {
        return ''
    }

    const joined = (pieces(source, state, path, extra) ?? [])
        .map((piece) => piece.text)
        .join('')
        .trim()
    const cut = truncate(joined, limit)

    if (cut.cut) {
        state.warnings.push({ code: 'CARD-200', message: 'Text was shortened to fit the card', path })
    }

    return cut.text
}

function rich(
    source: string,
    state: State,
    path: string,
    limit: number,
    extra?: Record<string, unknown>
): RichText {
    const result = richText(pieces(source, state, path, extra) ?? [])
    const trimmed = plainText(result).trim() === '' ? [] : result
    const cut = truncateRich(trimmed, limit)

    if (cut.cut) {
        state.warnings.push({ code: 'CARD-200', message: 'Text was shortened to fit the card', path })
    }

    return cut.text
}

const firstLine = (message: string) => message.split(/\r?\n/, 1)[0] ?? ''

function defaultItems(
    source: Exclude<ListSource, 'custom'>,
    state: State
): Array<{ item: unknown; text: RichText }> {
    const lists = state.input.lists ?? {}
    const catalog = strings(state.locale)
    const time = new Intl.DateTimeFormat(state.locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: state.input.timezone ?? 'UTC'
    })

    switch (source) {
        case 'changes':
            return (lists.changes ?? []).map((change) => ({
                item: change,
                text: [
                    { text: sanitizeValue(change.shortSha), code: true as const },
                    { text: ` ${truncate(sanitizeValue(firstLine(change.message)), 120).text}` }
                ]
            }))
        case 'authors':
            return (lists.authors ?? []).map((author) => ({
                item: author,
                text: plain(
                    author.commits > 0
                        ? `${sanitizeValue(author.name)} · ${catalog.commits(author.commits)}`
                        : sanitizeValue(author.name)
                )
            }))
        case 'pullRequests':
            return (lists.pullRequests ?? []).map((pr) => ({
                item: pr,
                text: [
                    {
                        text: `#${pr.number} ${sanitizeValue(pr.title)}`,
                        ...(pr.url && HTTPS.test(pr.url) && { href: pr.url })
                    }
                ]
            }))
        case 'approvals':
            return (lists.approvals ?? []).map((approval) => ({
                item: approval,
                text: plain(
                    `${sanitizeValue(approval.name)} ${sanitizeValue(approval.decision)} · ${
                        Number.isNaN(Date.parse(approval.at))
                            ? approval.at
                            : time.format(new Date(approval.at))
                    }`
                )
            }))
    }
}

function listCount(source: ListSource | undefined, state: State): number | undefined {
    const lists = state.input.lists ?? {}

    return source && source !== 'custom' ? (lists[source]?.length ?? 0) : undefined
}

function renderList(
    block: Extract<BlockTemplate, { type: 'list' }>,
    state: State,
    path: string
): RenderedChild | undefined {
    const max = Math.min(
        Math.max(block.maxItems ?? CARD_LIMITS.listItemsDefault, 1),
        CARD_LIMITS.listItemsMax
    )
    const entries =
        block.source === 'custom'
            ? (block.items ?? []).slice(0, CARD_LIMITS.customItems).map((source, i) => ({
                  item: { value: text(source, state, `${path}.items[${i}]`, VALUE_LIMITS.listItem) },
                  text: rich(source, state, `${path}.items[${i}]`, VALUE_LIMITS.listItem)
              }))
            : defaultItems(block.source, state)
    const items = entries
        .map(({ item, text: fallback }) =>
            block.item
                ? rich(block.item, state, `${path}.item`, VALUE_LIMITS.listItem, { item })
                : truncateRich(fallback, VALUE_LIMITS.listItem).text
        )
        .filter((item) => plainText(item).trim() !== '')

    if (items.length === 0) {
        return undefined
    }

    const title = text(block.title, state, `${path}.title`, VALUE_LIMITS.header)

    return {
        type: 'list',
        ...(title && { title }),
        items: items.slice(0, max),
        more: Math.max(0, items.length - max)
    }
}

function renderFacts(
    block: Extract<BlockTemplate, { type: 'facts' }>,
    state: State,
    path: string
): RenderedChild | undefined {
    const facts: RenderedFact[] = []
    const add = (label: string, value: string, mono: boolean) => {
        if (value !== '') {
            facts.push({ label: truncate(label, VALUE_LIMITS.factLabel).text, value, mono })
        }
    }

    if (block.includeReleaseFields) {
        for (const field of state.input.releaseFields ?? []) {
            add(
                sanitizeValue(field.label),
                truncate(sanitizeValue(field.value).trim(), VALUE_LIMITS.factValue).text,
                field.mono ?? false
            )
        }
    }

    for (const [i, item] of (block.items ?? []).entries()) {
        add(
            text(item.label, state, `${path}.items[${i}].label`, VALUE_LIMITS.factLabel),
            text(item.value, state, `${path}.items[${i}].value`, VALUE_LIMITS.factValue),
            item.mono ?? false
        )
    }

    return facts.length > 0 ? { type: 'facts', items: facts } : undefined
}

function renderChild(block: BlockTemplate, state: State, path: string): RenderedChild | undefined {
    switch (block.type) {
        case 'text': {
            const body = rich(block.text, state, `${path}.text`, VALUE_LIMITS.text)

            return body.length > 0 ? { type: 'text', text: body } : undefined
        }
        case 'list':
            return renderList(block, state, path)
        case 'facts':
            return renderFacts(block, state, path)
        default:
            return undefined
    }
}

function linkItems(
    block: Extract<BlockTemplate, { type: 'links' }>,
    state: State,
    path: string
): RenderedLink[] {
    const catalog = strings(state.locale)
    const { urls } = state.input
    const out: RenderedLink[] = []

    for (const [i, item] of block.items.entries()) {
        if (typeof item === 'string') {
            const known = {
                release_notes: [catalog.releaseNotes, urls.releaseNotes],
                build_log: [catalog.buildLog, urls.buildLog],
                run_log: [catalog.runLog, urls.runLog],
                open_in_grant: [catalog.openInGrant, urls.openInGrant]
            }[item]
            const [label, url] = known as [string, string | undefined]

            if (url && HTTPS.test(url)) {
                out.push({ label, url, kind: item })
            }

            continue
        }

        const url = text(item.url, state, `${path}.items[${i}].url`, 2000)
        const label = text(item.label, state, `${path}.items[${i}].label`, VALUE_LIMITS.linkLabel)

        if (url === '') {
            continue
        }

        if (!HTTPS.test(url) || label === '') {
            state.warnings.push({
                code: 'CARD-208',
                message: 'A link without an https URL or a label was left out',
                path: `${path}.items[${i}]`
            })
            continue
        }

        out.push({ label, url })
    }

    return out.slice(0, CARD_LIMITS.links)
}

/** At most 5 interactive buttons per card; the rest go behind "More actions" (D-08.12, 08 §12.4). */
function limitButtons(buttons: RenderedButton[], state: State, room: number): RenderedButton[] {
    const labelled = buttons.map((button) => {
        const cut = truncate(button.label, VALUE_LIMITS.buttonLabel)

        if (cut.cut) {
            state.warnings.push({
                code: 'CARD-204',
                message: 'Button label longer than 30 characters was shortened'
            })
        }

        return { ...button, label: cut.text }
    })
    const interactive = labelled.filter((button) => button.payload !== null)

    if (interactive.length <= room) {
        return labelled
    }

    // Recommended first among those kept, then the rest in their order, until 4 fit.
    const keep = new Set(
        [
            ...interactive.filter((button) => button.recommended),
            ...interactive.filter((button) => !button.recommended)
        ].slice(0, Math.max(0, room - 1))
    )

    state.warnings.push({
        code: 'CARD-201',
        message: 'Too many buttons; extra actions moved to "More actions"'
    })

    return [
        ...labelled.filter((button) => button.payload === null || keep.has(button)),
        {
            label: strings(state.locale).moreActions,
            style: 'default',
            recommended: false,
            payload: null,
            url: state.input.urls.openInGrant
        }
    ]
}

export function renderCard(template: CardTemplate, input: CardInput): CardDocument {
    const state: State = { input, locale: input.locale ?? 'en', warnings: [] }
    const blocks: RenderedBlock[] = []
    let buttonRoom: number = CARD_LIMITS.interactiveButtons

    for (const [i, block] of template.blocks.entries()) {
        const path = `blocks[${i}]`

        switch (block.type) {
            case 'header': {
                const title = text(block.title, state, `${path}.title`, VALUE_LIMITS.header) || template.event
                const subtitle = text(block.subtitle, state, `${path}.subtitle`, VALUE_LIMITS.header)

                blocks.push({ type: 'header', title, ...(subtitle && { subtitle }) })
                break
            }
            case 'status': {
                if (input.status) {
                    const extra = text(block.text, state, `${path}.text`, VALUE_LIMITS.status)

                    blocks.push({
                        type: 'status',
                        status: input.status,
                        label: strings(state.locale).status[input.status],
                        ...(extra && { text: extra })
                    })
                }
                break
            }
            case 'text':
            case 'list':
            case 'facts': {
                const child = renderChild(block, state, path)

                if (child) {
                    blocks.push(child)
                }
                break
            }
            case 'collapsible': {
                const children = block.blocks
                    .slice(0, CARD_LIMITS.collapsibleChildren)
                    .map((child, k) => renderChild(child, state, `${path}.blocks[${k}]`))
                    .filter((child): child is RenderedChild => child !== undefined)

                if (children.length > 0) {
                    const title = text(block.title, state, `${path}.title`, VALUE_LIMITS.header)
                    const count = listCount(block.countSource, state)

                    blocks.push({
                        type: 'collapsible',
                        title: count === undefined ? title : `${title} (${count})`,
                        preview: Math.min(Math.max(block.preview ?? 0, 0), CARD_LIMITS.collapsiblePreview),
                        blocks: children
                    })
                }
                break
            }
            case 'divider':
                blocks.push({ type: 'divider' })
                break
            case 'image': {
                const url = text(block.url, state, `${path}.url`, 2000)
                const alt = text(block.alt, state, `${path}.alt`, VALUE_LIMITS.header)

                if (HTTPS.test(url) && alt !== '') {
                    blocks.push({ type: 'image', url, alt })
                } else if (url !== '') {
                    state.warnings.push({
                        code: 'CARD-208',
                        message: 'An image without an https URL or alt text was left out',
                        path
                    })
                }
                break
            }
            case 'context': {
                const body = rich(block.text, state, `${path}.text`, VALUE_LIMITS.context)

                if (body.length > 0) {
                    blocks.push({ type: 'context', text: body })
                }
                break
            }
            case 'actions': {
                const candidates =
                    block.items === 'auto'
                        ? (input.buttons?.auto ?? [])
                        : block.items
                              .map((item) => input.buttons?.resolve?.(item))
                              .filter((button): button is RenderedButton => button !== undefined)
                const buttons = limitButtons(candidates, state, buttonRoom)

                buttonRoom -= buttons.filter((button) => button.payload !== null).length

                if (buttons.length > 0) {
                    blocks.push({ type: 'actions', buttons })
                }
                break
            }
            case 'links': {
                const items = linkItems(block, state, path)

                if (items.length > 0) {
                    blocks.push({ type: 'links', items })
                }
                break
            }
        }
    }

    const header = blocks.find((block) => block.type === 'header')
    const status = blocks.find((block) => block.type === 'status')

    return {
        cardKey: input.cardKey,
        event: template.event,
        rev: input.rev,
        locale: state.locale,
        grantUrl: input.urls.openInGrant,
        blocks,
        fallbackText: [
            header ? [header.title, header.subtitle].filter(Boolean).join(' · ') : template.event,
            status ? `— ${status.label}${status.text ? ` · ${status.text}` : ''}` : ''
        ]
            .filter(Boolean)
            .join(' '),
        warnings: state.warnings
    }
}
