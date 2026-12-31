// SPDX-License-Identifier: Apache-2.0
// renderCard (.plan/08 §1.4, §4, §6): a card template and the event's context become a platform-neutral
// CardDocument. A line with a value that renders empty is left out, and a field or block with nothing
// left is left out too (D-08.1, D-08.21); a value that cannot be rendered becomes "—" with a warning, and
// nothing here can make the whole card fail (08 §1.3).

import type { RunStatus } from '@grantgate/config-model'
import { parseTemplate, parseTimestamp, render, stringify } from '@grantgate/expression'
import { said } from '@grantgate/words'
import { strings } from './i18n.ts'
import {
    type Piece,
    plain,
    plainText,
    richText,
    safeUrl,
    sanitizeValue,
    truncate,
    truncateRich
} from './text.ts'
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
    /** Buttons a block can name by hand. */
    chosenButtons: 10,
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
    issues?: string[]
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
    /** How many a list stands for where it holds only the first of them: counted, and said as more. */
    totals?: { changes?: number }
    /** Release custom fields with `showOnCard`, in release-type order (08 §4.5). */
    releaseFields?: Array<{ label: string; value: string; mono?: boolean }>
    status?: RunStatus | null
    /** Who the status is owed to: "Rejected by …". A name, shown as plain text. */
    statusBy?: string
    /** A run cancelled though it may have been sent: said beside its status. */
    mayStillBeRunning?: boolean
    /** Buttons computed by core: availability, rules and guards are decided there (08 §4.9). */
    buttons?: {
        auto?: RenderedButton[]
        resolve?: (item: ActionItem) => RenderedButton | undefined
    }
    urls: {
        openInGrant: string
        /** Where what a card leaves out of its release is read, when `openInGrant` is a run's page. */
        release?: string
        releaseNotes?: string
        buildLog?: string
        runLog?: string
    }
}

const HTTPS = /^https:\/\/[^\s<>"]+$/i
const GRANT_URL = /^https?:\/\/[^\s<>"]+$/i

/** Longer URLs are left out rather than cut, since a cut URL points somewhere else. */
const URL_LIMIT = 2000

interface State {
    input: CardInput
    locale: Locale
    /** The channel's time zone, or UTC when it is not a valid IANA name (CARD-209). */
    timezone: string
    /** Whether the card has its one "More actions" button yet (D-08.12). */
    moreActions: boolean
    /** A link or image was omitted because its template could not be evaluated. */
    failedUrl?: true
    warnings: CardIssue[]
}

/** The status word (08 §4.3), with who it is owed to and what is still to be said of it. */
function statusLabel(status: RunStatus, state: State): string {
    const catalog = strings(state.locale)
    // A name is one line: it must not add lines of its own under the status.
    const by = sanitizeValue(state.input.statusBy ?? '')
        .replace(/\s+/g, ' ')
        .trim()
    const word = by ? catalog.statusBy(catalog.status[status], by) : catalog.status[status]
    const label = state.input.mayStillBeRunning ? `${word} (${catalog.mayStillBeRunning})` : word

    return truncate(label, VALUE_LIMITS.status).text
}

/** A warning that names the engine's code where there is one: the code only, its words go in `detail`. */
function replaced(cause: { code: string } | undefined) {
    const sentence = 'A value could not be rendered and was replaced with "—"'

    if (!cause) return said('CARD-208.value', { message: sentence })

    const params = { code: cause.code }

    return said('CARD-208.value_code', { params, message: `${sentence} (${cause.code})` })
}

/** The same of a URL, which is left out whole. */
function dropped(cause: { code: string } | undefined) {
    const sentence = 'A URL could not be rendered and was left out'

    if (!cause) return said('CARD-208.url', { message: sentence })

    const params = { code: cause.code }

    return said('CARD-208.url_code', { params, message: `${sentence} (${cause.code})` })
}

const unrenderable = (state: State, path: string, cause?: { code: string; message: string }) =>
    state.warnings.push({
        code: 'CARD-208',
        // The code only: the engine's words may quote what it was given, and go in `detail`.
        ...replaced(cause),
        ...(cause && { detail: cause.message }),
        path
    })

function validTimezone(timezone: string | undefined, warnings: CardIssue[]): string {
    if (timezone === undefined) {
        return 'UTC'
    }

    try {
        new Intl.DateTimeFormat('en', { timeZone: timezone })
        return timezone
    } catch {
        warnings.push({
            code: 'CARD-209',
            ...said('CARD-209', {
                params: { zone: timezone },
                message: `The channel's time zone "${timezone}" is not valid; times are shown in UTC. Set an IANA time zone such as Asia/Bangkok on the channel.`
            })
        })
        return 'UTC'
    }
}

const shortened = () => said('CARD-200', { message: 'Text was shortened to fit the card' })

const notSafe = () =>
    said('CARD-208.url_shape', {
        message:
            'A URL must use https and either have its scheme and host written in the template or be a single value; it was left out'
    })

const tooLong = () =>
    said('CARD-208.url_long', {
        params: { max: URL_LIMIT },
        message: `A URL longer than ${URL_LIMIT} characters was left out`
    })

const movedOn = () => said('CARD-201', { message: 'Too many buttons; extra actions moved to "More actions"' })

/**
 * A template as pieces: the builder's text, and each interpolated value as plain text. A line of the
 * builder's text with a value that renders empty is left out whole, so no label or separator is left
 * hanging (D-08.21); a value that cannot be rendered becomes "—" and the rest of the line stays.
 */
function pieces(
    source: string,
    state: State,
    path: string,
    extra: Record<string, unknown> = {},
    reportError: (cause?: { code: string; message: string }) => void = (cause) =>
        unrenderable(state, path, cause)
): Piece[] {
    const { ast, issues } = parseTemplate(source)

    if (!ast) {
        reportError(issues[0])
        return [{ text: '—', value: true }]
    }

    const activation = { ...state.input.context, ...extra }
    const lines: Array<{ pieces: Piece[]; empty: boolean }> = [{ pieces: [], empty: false }]

    for (const part of ast.parts) {
        let line = lines.at(-1) as (typeof lines)[number]

        if (part.kind === 'text') {
            for (const [i, segment] of part.value.split('\n').entries()) {
                if (i > 0) {
                    line = { pieces: [], empty: false }
                    lines.push(line)
                }

                if (segment !== '') {
                    line.pieces.push({ text: segment, value: false })
                }
            }
            continue
        }

        const { value, error } = render(source.slice(part.range.start, part.range.end), activation, {
            context: 'card',
            target: 'text',
            timezone: state.timezone,
            strict: false
        })

        if (error) {
            reportError(error)
            line.pieces.push({ text: '—', value: true })
            continue
        }

        const text = sanitizeValue(
            typeof value === 'string'
                ? value
                : value === null || value === undefined
                  ? ''
                  : stringify(value as never)
        )

        if (text.trim() === '') {
            line.empty = true
        } else {
            line.pieces.push({ text, value: true })
        }
    }

    return lines
        .filter((line) => !line.empty)
        .flatMap((line, i) => (i === 0 ? line.pieces : [{ text: '\n', value: false }, ...line.pieces]))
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

    const joined = pieces(source, state, path, extra)
        .map((piece) => piece.text)
        .join('')
        .trim()
    const cut = truncate(joined, limit)

    if (cut.cut) {
        state.warnings.push({ code: 'CARD-200', ...shortened(), path })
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
    const result = richText(pieces(source, state, path, extra))
    const trimmed = plainText(result).trim() === '' ? [] : result
    const cut = truncateRich(trimmed, limit)

    if (cut.cut) {
        state.warnings.push({ code: 'CARD-200', ...shortened(), path })
    }

    return cut.text
}

/**
 * A link or image URL (D-08.23): `''` when it renders empty, undefined with a warning when it is left out.
 * A value can never choose the host (see `safeUrl`), and a URL is never shortened, since a cut URL
 * points somewhere else.
 */
function url(source: string, state: State, path: string): string | undefined {
    let failed = false
    const parts = pieces(source, state, path, {}, (cause) => {
        failed = true
        state.warnings.push({
            code: 'CARD-208',
            ...dropped(cause),
            ...(cause && { detail: cause.message }),
            path
        })
    })
    if (failed) {
        state.failedUrl = true
        return undefined
    }

    if (parts.every((piece) => piece.text.trim() === '')) {
        return ''
    }

    const safe = safeUrl(parts)
    const problem = safe === undefined ? notSafe() : safe.length > URL_LIMIT ? tooLong() : undefined

    if (problem) {
        state.warnings.push({ code: 'CARD-208', ...problem, path })
        return undefined
    }

    return safe
}

const firstLine = (message: string) => message.split(/\r?\n/, 1)[0] ?? ''

/** The entries of a list source and the default format of one entry (08 §6.3). */
function sourceItems(
    source: Exclude<ListSource, 'custom'>,
    state: State
): { entries: unknown[]; format: (entry: unknown) => RichText } {
    const lists = state.input.lists ?? {}
    const catalog = strings(state.locale)

    switch (source) {
        case 'changes':
            return {
                entries: lists.changes ?? [],
                format: (entry) => {
                    const change = entry as Change
                    const sha = sanitizeValue(change.shortSha)
                    const message = truncate(sanitizeValue(firstLine(change.message)), 120).text

                    // One sent as a line of text has no SHA.
                    return sha ? [{ text: sha, code: true }, { text: ` ${message}` }] : plain(message)
                }
            }
        case 'authors':
            return {
                entries: lists.authors ?? [],
                format: (entry) => {
                    const author = entry as Author

                    return plain(
                        author.commits > 0
                            ? `${sanitizeValue(author.name)} · ${catalog.commits(author.commits)}`
                            : sanitizeValue(author.name)
                    )
                }
            }
        case 'pullRequests':
            return {
                entries: lists.pullRequests ?? [],
                format: (entry) => {
                    const pr = entry as PullRequest

                    return [
                        {
                            text: `#${pr.number} ${sanitizeValue(pr.title)}`,
                            ...(pr.url && HTTPS.test(pr.url) && { href: pr.url })
                        }
                    ]
                }
            }
        case 'approvals': {
            const time = new Intl.DateTimeFormat(state.locale, {
                dateStyle: 'medium',
                timeStyle: 'short',
                timeZone: state.timezone,
                // As the `date` filter does: Thai would otherwise show Buddhist-era years.
                calendar: 'gregory',
                numberingSystem: 'latn'
            })

            return {
                entries: lists.approvals ?? [],
                format: (entry) => {
                    const approval = entry as Approval
                    // Only RFC 3339 with Z or an offset: other strings would be read in the host's zone.
                    const date = parseTimestamp(approval.at)
                    const at = date ? time.format(date) : sanitizeValue(approval.at)

                    return plain(
                        `${sanitizeValue(approval.name)} ${sanitizeValue(approval.decision)} · ${at}`
                    )
                }
            }
        }
    }
}

function listCount(source: ListSource | undefined, state: State): number | undefined {
    if (!source || source === 'custom') return undefined

    const held = state.input.lists?.[source]?.length ?? 0

    return source === 'changes' ? Math.max(held, state.input.totals?.changes ?? 0) : held
}

/**
 * Items are rendered only until `maxItems` are shown; the entries after them are counted in "… and N
 * more". An entry whose `item` template renders empty keeps the source's default format, so a change or
 * an author is never left out of the list unnoticed (D-08.21).
 */
function renderList(
    block: Extract<BlockTemplate, { type: 'list' }>,
    state: State,
    path: string
): RenderedChild | undefined {
    const max = Math.min(
        Math.max(block.maxItems ?? CARD_LIMITS.listItemsDefault, 1),
        CARD_LIMITS.listItemsMax
    )
    const limit = VALUE_LIMITS.listItem
    const items: RichText[] = []
    const shown = (item: RichText) => plainText(item).trim() !== ''
    let total: number
    let used = 0

    if (block.source === 'custom') {
        const sources = (block.items ?? []).slice(0, CARD_LIMITS.customItems)

        total = sources.length

        for (const [i, source] of sources.entries()) {
            if (items.length === max) {
                break
            }

            used++

            const value = rich(source, state, `${path}.items[${i}]`, limit)
            const item =
                block.item && shown(value)
                    ? rich(block.item, state, `${path}.item`, limit, { item: { value: plainText(value) } })
                    : value

            if (shown(item)) {
                items.push(item)
            }
        }
    } else {
        const { entries, format } = sourceItems(block.source, state)

        total = listCount(block.source, state) ?? entries.length

        for (const entry of entries) {
            if (items.length === max) {
                break
            }

            used++

            const templated = block.item
                ? rich(block.item, state, `${path}.item`, limit, { item: entry })
                : []
            const item = shown(templated) ? templated : truncateRich(format(entry), limit).text

            if (shown(item)) {
                items.push(item)
            }
        }
    }

    if (items.length === 0) {
        return undefined
    }

    const title = text(block.title, state, `${path}.title`, VALUE_LIMITS.header)

    return { type: 'list', ...(title && { title }), items, more: total - used }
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

    if (facts.length > CARD_LIMITS.facts) {
        // Release fields can add more than the 10 facts a block allows: the rest are a link away.
        const more = strings(state.locale).moreFacts

        const max = CARD_LIMITS.facts - 1
        const message = `Too many facts; the first ${max} are shown and the rest are in Grant`

        state.warnings.push({ code: 'CARD-203', ...said('CARD-203', { params: { max }, message }), path })
        facts.splice(CARD_LIMITS.facts - 1, Infinity, {
            label: more,
            value: more,
            mono: false,
            href: releasePage(state.input)
        })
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
            // Grant's own URL is the operator's GRANT_BASE_URL, which may be http on an internal network;
            // provider links must be https (D-08.24).
            const allowed = item === 'open_in_grant' ? GRANT_URL : HTTPS

            if (url && allowed.test(url)) {
                out.push({ label, url, kind: item })
            } else if (url) {
                state.warnings.push({
                    code: 'CARD-208',
                    ...linkLeftOut(label, item === 'open_in_grant'),
                    path: `${path}.items[${i}]`
                })
            }

            continue
        }

        const href = url(item.url, state, `${path}.items[${i}].url`)
        const label = text(item.label, state, `${path}.items[${i}].label`, VALUE_LIMITS.linkLabel)

        if (href === undefined || href === '') {
            continue
        }

        if (label === '') {
            const message = 'A link whose label renders empty was left out; give it a label'

            state.warnings.push({
                code: 'CARD-208',
                ...said('CARD-208.no_label', { message }),
                path: `${path}.items[${i}]`
            })
            continue
        }

        out.push({ label, url: href })
    }

    return out.slice(0, CARD_LIMITS.links)
}

function linkLeftOut(label: string, grant: boolean) {
    const left = `The "${label}" link was left out: its URL must`

    return grant
        ? said('CARD-208.grant_link', {
              params: { label },
              message: `${left} be http or https; check GRANT_BASE_URL`
          })
        : said('CARD-208.https_link', { params: { label }, message: `${left} use https` })
}

/** Where the release is read: what a card has no room for is of its release. */
const releasePage = ({ urls }: CardInput) => urls.release ?? urls.openInGrant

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

    // Once "More actions" is on the card, every later action is behind it too.
    if (interactive.length <= (state.moreActions ? 0 : room)) {
        return labelled
    }

    if (state.moreActions) {
        // "More actions" is already on the card: the rest of the actions are behind it too.
        state.warnings.push({ code: 'CARD-201', ...movedOn() })

        return labelled.filter((button) => button.payload === null)
    }

    state.moreActions = true

    // Recommended first among those kept, then the rest in their order, until 4 fit.
    const keep = new Set(
        [
            ...interactive.filter((button) => button.recommended),
            ...interactive.filter((button) => !button.recommended)
        ].slice(0, Math.max(0, room - 1))
    )

    state.warnings.push({ code: 'CARD-201', ...movedOn() })

    return [
        ...labelled.filter((button) => button.payload === null || keep.has(button)),
        {
            label: strings(state.locale).moreActions,
            style: 'default',
            recommended: false,
            payload: null,
            url: releasePage(state.input)
        }
    ]
}

export function renderCard(template: CardTemplate, input: CardInput): CardDocument {
    const warnings: CardIssue[] = []
    const state: State = {
        input,
        locale: input.locale ?? 'en',
        timezone: validTimezone(input.timezone, warnings),
        moreActions: false,
        warnings
    }
    const eventName = strings(state.locale).events[template.event]
    const blocks: RenderedBlock[] = []
    let buttonRoom: number = CARD_LIMITS.interactiveButtons

    for (const [i, block] of template.blocks.entries()) {
        const path = `blocks[${i}]`

        switch (block.type) {
            case 'header': {
                if (blocks.some((other) => other.type === 'header')) {
                    // A card has one header (CARD-109); Google Chat could not show a second one.
                    const message = 'A card has one header block; this one was left out'

                    state.warnings.push({ code: 'CARD-109', ...said('CARD-109.left_out', { message }), path })
                    break
                }

                const title = text(block.title, state, `${path}.title`, VALUE_LIMITS.header) || eventName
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
                        label: statusLabel(input.status, state),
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
                    // A section always has a title to open it by, even when the template's renders empty.
                    const title =
                        text(block.title, state, `${path}.title`, VALUE_LIMITS.header) ||
                        strings(state.locale).details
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
                const src = url(block.url, state, `${path}.url`)
                const alt = text(block.alt, state, `${path}.alt`, VALUE_LIMITS.header)

                if (src && alt !== '') {
                    blocks.push({ type: 'image', url: src, alt })
                } else if (src) {
                    const message = 'An image whose alt text renders empty was left out; give it alt text'

                    state.warnings.push({ code: 'CARD-208', ...said('CARD-208.no_alt', { message }), path })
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

    if (state.failedUrl && !blocks.some((block) => block.type !== 'divider')) {
        blocks.unshift({ type: 'header', title: eventName })
    }

    const header = blocks.find((block) => block.type === 'header')
    const status = blocks.find((block) => block.type === 'status')

    return {
        cardKey: input.cardKey,
        event: template.event,
        rev: input.rev,
        locale: state.locale,
        grantUrl: releasePage(input),
        blocks,
        fallbackText: [
            header ? [header.title, header.subtitle].filter(Boolean).join(' · ') : eventName,
            status ? `— ${status.label}${status.text ? ` · ${status.text}` : ''}` : ''
        ]
            .filter(Boolean)
            .join(' '),
        // The same warning from every item of a list is reported once.
        warnings: warnings.filter(
            (warning, i) =>
                warnings.findIndex(
                    (other) =>
                        other.code === warning.code &&
                        other.path === warning.path &&
                        other.message === warning.message
                ) === i
        )
    }
}
