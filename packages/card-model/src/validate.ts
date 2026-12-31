// SPDX-License-Identifier: Apache-2.0
// Card template checks at publish (.plan/08 §13.1). config-model stores `cards[].blocks` as given and
// leaves their shape to this package, so every block, property and template is checked here.

import { checkTemplate, parseTemplate } from '@grantgate/expression'
import { said, type Words } from '@grantgate/words'
import { CARD_LIMITS } from './render.ts'
import { WRITTEN_ORIGIN } from './text.ts'
import {
    BLOCK_KINDS,
    type BlockKind,
    type BlockTemplate,
    BUTTON_OPS,
    type ButtonOp,
    type CardEvent,
    type CardIssue,
    type CardTemplate,
    type LinkKind,
    type ListSource
} from './types.ts'

export interface CardReferences {
    actions: readonly string[]
    environments: readonly string[]
    /** The environments each action runs in: a button that names none of several is left off its card. */
    actionEnvironments?: ReadonlyMap<string, readonly string[]>
}

/** Which button operations each event's card may carry (08 §4.9.1, CARD-107). */
export const OPS_BY_EVENT: Record<CardEvent, readonly ButtonOp[]> = {
    'release.ready': ['run', 'request'],
    'release.failed': [],
    'run.awaiting_approval': ['approve', 'reject', 'cancel'],
    'run.started': ['cancel'],
    'run.finished': ['run', 'request'],
    'environment.frozen': []
}

const PROPS: Record<BlockTemplate['type'], { required: string[]; optional: string[] }> = {
    header: { required: ['title'], optional: ['subtitle'] },
    status: { required: [], optional: ['text'] },
    text: { required: ['text'], optional: [] },
    facts: { required: [], optional: ['items', 'includeReleaseFields'] },
    list: { required: ['source'], optional: ['title', 'items', 'item', 'maxItems'] },
    collapsible: { required: ['title', 'blocks'], optional: ['countSource', 'preview'] },
    divider: { required: [], optional: [] },
    image: { required: ['url', 'alt'], optional: [] },
    context: { required: ['text'], optional: [] },
    actions: { required: ['items'], optional: [] },
    links: { required: ['items'], optional: [] }
}

/** Where a list takes its lines from, and what a collapsible block can count. */
export const LIST_SOURCES: readonly ListSource[] = [
    'changes',
    'authors',
    'pullRequests',
    'approvals',
    'custom'
]
/** The links whose addresses Grant knows. */
export const LINK_KINDS: readonly LinkKind[] = ['release_notes', 'build_log', 'run_log', 'open_in_grant']
const OPS: readonly ButtonOp[] = BUTTON_OPS
/** The kinds a collapsible block can hold. */
export const CHILD_KINDS: readonly BlockKind[] = ['text', 'list', 'facts']

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

const isWhole = (value: unknown, min: number, max: number) =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max

const missing = (name: unknown) => {
    const message = `\`${name}\` does not exist`

    return said('CARD-106', { params: { name: String(name) }, message })
}

const linkShape = () => {
    const kinds = [...LINK_KINDS]
    const message = `A link is one of ${kinds.join(', ')} or \`{ label, url }\``

    return said('CARD-101.link_shape', { params: { kinds }, message })
}

class Checker {
    readonly issues: CardIssue[] = []
    readonly event: CardEvent
    readonly refs: CardReferences

    constructor(event: CardEvent, refs: CardReferences) {
        this.event = event
        this.refs = refs
    }

    add(code: string, { message, words }: { message: string; words?: Words | undefined }, path: string) {
        this.issues.push({ code, message, path, ...(words && { words }) })
    }

    /** A template string: it must parse, and use only the card context (plus `item` where allowed). */
    template(value: unknown, path: string, options: { item?: boolean; required?: boolean } = {}) {
        if (value === undefined && !options.required) {
            return
        }

        if (typeof value !== 'string') {
            // A missing property may already be reported by `props`: one issue per path.
            if (!this.issues.some((issue) => issue.path === path)) {
                const message = `\`${path}\` must be text`
                this.add('CARD-101', said('CARD-101.text', { params: { path }, message }), path)
            }
            return
        }

        const { ast, issues } = parseTemplate(value)
        const found = ast ? checkTemplate(ast, 'card', 'text') : issues

        for (const problem of found) {
            this.add(problem.code, problem, path)
        }

        if (
            !options.item &&
            ast?.parts.some((part) => part.kind === 'interpolation' && part.path[0] === 'item')
        ) {
            const message = '`item` is available only in a list `item` template'
            this.add('TPL-110', said('TPL-110.item', { message }), path)
        }
    }

    /**
     * A link or image URL template: https, with the scheme and host written by the builder, or the whole
     * URL one value (D-08.23). Values after a written host are percent-encoded when the card renders.
     */
    url(value: unknown, path: string, image: boolean) {
        if (typeof value !== 'string') {
            return
        }

        const { ast } = parseTemplate(value)
        const parts = ast?.parts ?? []
        const [first] = parts

        if (!ast || parts.length === 0 || (parts.length === 1 && first?.kind === 'interpolation')) {
            return
        }

        if (first?.kind === 'text' && parts.length === 1) {
            if (!/^https:\/\//i.test(first.value.trim())) {
                const written = image
                    ? said('CARD-104', { message: 'Image URL must use https' })
                    : said('CARD-108.https', { message: 'Link URL must use https' })

                this.add(image ? 'CARD-104' : 'CARD-108', written, path)
            }
            return
        }

        if (first?.kind !== 'text' || !WRITTEN_ORIGIN.test(first.value.trimStart())) {
            const message =
                'Write the scheme and host of a URL in the template (`https://host/…`), or make the whole URL a single value'
            this.add('CARD-108', said('CARD-108.host', { message }), path)
        }
    }

    props(block: Record<string, unknown>, type: BlockTemplate['type'], path: string) {
        const { required, optional } = PROPS[type]

        for (const key of Object.keys(block)) {
            if (key !== 'type' && !required.includes(key) && !optional.includes(key)) {
                const message = `Invalid property \`${key}\` on \`${type}\` block`
                const written = said('CARD-101.property', { params: { key, type }, message })

                this.add('CARD-101', written, `${path}.${key}`)
            }
        }

        for (const key of required) {
            if (block[key] === undefined) {
                const message = `The \`${type}\` block needs \`${key}\``
                this.add(
                    'CARD-101',
                    said('CARD-101.needs', { params: { key, type }, message }),
                    `${path}.${key}`
                )
            }
        }
    }

    block(raw: unknown, path: string, nested: boolean) {
        if (
            !isObject(raw) ||
            typeof raw.type !== 'string' ||
            !(BLOCK_KINDS as readonly string[]).includes(raw.type)
        ) {
            const type = String(isObject(raw) ? raw.type : raw)
            const message = `Unknown block type \`${type}\``
            this.add('CARD-100', said('CARD-100', { params: { type }, message }), path)
            return
        }

        const type = raw.type as BlockTemplate['type']

        if (nested && type === 'collapsible') {
            this.add('CARD-103', said('CARD-103', { message: 'Collapsible blocks cannot be nested' }), path)
            return
        }

        if (nested && !CHILD_KINDS.includes(type)) {
            const message = `A collapsible block can hold text, list and facts blocks, not \`${type}\``
            this.add('CARD-101', said('CARD-101.cannot_hold', { params: { type }, message }), path)
            return
        }

        this.props(raw, type, path)

        switch (type) {
            case 'header':
                this.template(raw.title, `${path}.title`, { required: true })
                this.template(raw.subtitle, `${path}.subtitle`)
                break
            case 'status':
                this.template(raw.text, `${path}.text`)
                break
            case 'text':
            case 'context':
                this.template(raw.text, `${path}.text`, { required: true })
                break
            case 'facts': {
                const items = raw.items ?? []

                if (!Array.isArray(items) || items.length > CARD_LIMITS.facts) {
                    const max = CARD_LIMITS.facts
                    const message = `\`items\` must be a list of at most ${max} facts`
                    const written = said('CARD-101.facts', { params: { max }, message })

                    this.add('CARD-101', written, `${path}.items`)
                    break
                }

                for (const [i, item] of items.entries()) {
                    const at = `${path}.items[${i}]`

                    if (!isObject(item)) {
                        const message = 'A fact needs `label` and `value`'
                        this.add('CARD-101', said('CARD-101.fact_needs', { message }), at)
                        continue
                    }

                    for (const key of Object.keys(item)) {
                        if (!['label', 'value', 'mono'].includes(key)) {
                            const message = `Invalid property \`${key}\` on a fact`
                            const written = said('CARD-101.fact_property', { params: { key }, message })

                            this.add('CARD-101', written, `${at}.${key}`)
                        }
                    }

                    this.template(item.label, `${at}.label`, { required: true })
                    this.template(item.value, `${at}.value`, { required: true })
                }

                if (raw.includeReleaseFields !== undefined && typeof raw.includeReleaseFields !== 'boolean') {
                    const message = '`includeReleaseFields` must be true or false'
                    const written = said('CARD-101.include_fields', { message })

                    this.add('CARD-101', written, `${path}.includeReleaseFields`)
                }
                break
            }
            case 'list':
                if (!LIST_SOURCES.includes(raw.source as ListSource)) {
                    const sources = [...LIST_SOURCES]
                    const message = `\`source\` must be one of ${sources.join(', ')}`
                    const written = said('CARD-101.source', { params: { sources }, message })

                    this.add('CARD-101', written, `${path}.source`)
                }

                if (raw.maxItems !== undefined && !isWhole(raw.maxItems, 1, CARD_LIMITS.listItemsMax)) {
                    const max = CARD_LIMITS.listItemsMax
                    const message = `\`maxItems\` must be a whole number from 1 to ${max}`
                    const written = said('CARD-101.max_items', { params: { max }, message })

                    this.add('CARD-101', written, `${path}.maxItems`)
                }

                if (raw.source === 'custom') {
                    if (
                        !Array.isArray(raw.items) ||
                        raw.items.length === 0 ||
                        raw.items.length > CARD_LIMITS.customItems
                    ) {
                        const max = CARD_LIMITS.customItems
                        const message = `A custom list needs 1 to ${max} \`items\``
                        const written = said('CARD-101.custom_items', { params: { max }, message })

                        this.add('CARD-101', written, `${path}.items`)
                    } else {
                        for (const [i, item] of raw.items.entries()) {
                            this.template(item, `${path}.items[${i}]`, { required: true })
                        }
                    }
                } else if (raw.items !== undefined) {
                    const message = '`items` is only for a custom list'
                    this.add('CARD-101', said('CARD-101.items_custom', { message }), `${path}.items`)
                }

                this.template(raw.title, `${path}.title`)
                this.template(raw.item, `${path}.item`, { item: true })
                break
            case 'collapsible': {
                this.template(raw.title, `${path}.title`, { required: true })

                if (raw.countSource !== undefined && !LIST_SOURCES.includes(raw.countSource as ListSource)) {
                    const sources = [...LIST_SOURCES]
                    const message = `\`countSource\` must be one of ${sources.join(', ')}`
                    const written = said('CARD-101.count_source', { params: { sources }, message })

                    this.add('CARD-101', written, `${path}.countSource`)
                }

                if (raw.preview !== undefined && !isWhole(raw.preview, 0, CARD_LIMITS.collapsiblePreview)) {
                    const max = CARD_LIMITS.collapsiblePreview
                    const message = `\`preview\` must be a whole number from 0 to ${max}`
                    const written = said('CARD-101.preview', { params: { max }, message })

                    this.add('CARD-101', written, `${path}.preview`)
                }

                const children = raw.blocks

                if (
                    !Array.isArray(children) ||
                    children.length === 0 ||
                    children.length > CARD_LIMITS.collapsibleChildren
                ) {
                    const max = CARD_LIMITS.collapsibleChildren
                    const message = `A collapsible block holds 1 to ${max} blocks`
                    const written = said('CARD-101.folded_blocks', { params: { max }, message })

                    this.add('CARD-101', written, `${path}.blocks`)
                    break
                }

                for (const [i, child] of children.entries()) {
                    this.block(child, `${path}.blocks[${i}]`, true)
                }
                break
            }
            case 'image': {
                this.template(raw.url, `${path}.url`, { required: true })
                this.template(raw.alt, `${path}.alt`, { required: true })

                this.url(raw.url, `${path}.url`, true)

                if (typeof raw.alt !== 'string' || raw.alt.trim() === '') {
                    this.add('CARD-105', said('CARD-105', { message: 'Image needs alt text' }), `${path}.alt`)
                }
                break
            }
            case 'actions':
                if (raw.items === 'auto') {
                    break
                }

                if (
                    !Array.isArray(raw.items) ||
                    raw.items.length === 0 ||
                    raw.items.length > CARD_LIMITS.chosenButtons
                ) {
                    const max = CARD_LIMITS.chosenButtons
                    const message = `\`items\` must be \`auto\` or a list of 1 to ${max} buttons`
                    const written = said('CARD-101.buttons', { params: { max }, message })

                    this.add('CARD-101', written, `${path}.items`)
                    break
                }

                for (const [i, item] of raw.items.entries()) {
                    const at = `${path}.items[${i}]`

                    if (!isObject(item) || !OPS.includes(item.op as ButtonOp)) {
                        const ops = [...OPS]
                        const message = `A button needs \`op\`: one of ${ops.join(', ')}`
                        this.add('CARD-101', said('CARD-101.button_op', { params: { ops }, message }), at)
                        continue
                    }

                    for (const key of Object.keys(item)) {
                        if (!['op', 'actionId', 'environmentId'].includes(key)) {
                            const message = `Invalid property \`${key}\` on a button; use op, actionId or environmentId`
                            const written = said('CARD-101.button_property', { params: { key }, message })

                            this.add('CARD-101', written, `${at}.${key}`)
                        }
                    }

                    for (const key of ['actionId', 'environmentId'] as const) {
                        if (item[key] !== undefined && typeof item[key] !== 'string') {
                            const message = `\`${key}\` must be text`
                            this.add(
                                'CARD-101',
                                said('CARD-101.text', { params: { path: key }, message }),
                                `${at}.${key}`
                            )
                        }
                    }

                    if (!OPS_BY_EVENT[this.event].includes(item.op as ButtonOp)) {
                        const op = String(item.op)
                        const message = `Button \`${op}\` is not allowed on \`${this.event}\` cards`
                        const written = said('CARD-107', { params: { op, event: this.event }, message })

                        this.add('CARD-107', written, at)
                    }

                    if (typeof item.actionId === 'string' && !this.refs.actions.includes(item.actionId)) {
                        this.add('CARD-106', missing(item.actionId), `${at}.actionId`)
                    }

                    const runsIn = this.refs.actionEnvironments?.get(item.actionId as string) ?? []

                    const placed = item.op === 'run' || item.op === 'request'

                    // As a release's card resolves it: with no environment named, never one of several.
                    if (placed && item.environmentId === undefined && runsIn.length > 1) {
                        const action = String(item.actionId)
                        const environments = runsIn.map((id) => `\`${id}\``)
                        const message = `\`${action}\` runs in more than one environment, so this button is left off the card; set \`environmentId\` to one of ${environments.join(', ')}`

                        this.issues.push({
                            code: 'CARD-110',
                            severity: 'warning',
                            ...said('CARD-110', { params: { action, environments }, message }),
                            path: at
                        })
                    }

                    if (
                        typeof item.environmentId === 'string' &&
                        !this.refs.environments.includes(item.environmentId)
                    ) {
                        this.add('CARD-106', missing(item.environmentId), `${at}.environmentId`)
                    }
                }
                break
            case 'links':
                if (
                    !Array.isArray(raw.items) ||
                    raw.items.length === 0 ||
                    raw.items.length > CARD_LIMITS.links
                ) {
                    const max = CARD_LIMITS.links
                    const message = `\`items\` must be a list of 1 to ${max} links`

                    this.add(
                        'CARD-101',
                        said('CARD-101.links', { params: { max }, message }),
                        `${path}.items`
                    )
                    break
                }

                for (const [i, item] of raw.items.entries()) {
                    const at = `${path}.items[${i}]`

                    if (typeof item === 'string') {
                        if (!LINK_KINDS.includes(item as LinkKind)) {
                            this.add('CARD-101', linkShape(), at)
                        }
                    } else if (isObject(item)) {
                        this.template(item.label, `${at}.label`, { required: true })
                        this.template(item.url, `${at}.url`, { required: true })
                        this.url(item.url, `${at}.url`, false)
                    } else {
                        this.add('CARD-101', linkShape(), at)
                    }
                }
                break
            case 'divider':
                break
        }
    }
}

/** Every problem with a card template, as CARD-1xx and TPL-* issues with paths. Empty when it is valid. */
export function validateCardTemplate(
    template: CardTemplate | { event: CardEvent; blocks: unknown },
    refs: CardReferences
): CardIssue[] {
    const checker = new Checker(template.event, refs)
    const blocks = template.blocks

    if (!Array.isArray(blocks) || blocks.length === 0) {
        const message = 'A card needs at least one block'
        checker.add('CARD-101', said('CARD-101.empty', { message }), 'blocks')
        return checker.issues
    }

    if (blocks.length > CARD_LIMITS.blocks) {
        const max = CARD_LIMITS.blocks
        const message = `A card can have at most ${max} blocks`

        checker.add('CARD-102', said('CARD-102', { params: { max }, message }), 'blocks')
    }

    let headers = 0

    for (const [i, block] of blocks.entries()) {
        checker.block(block, `blocks[${i}]`, false)

        if (isObject(block) && block.type === 'header' && ++headers > 1) {
            const message = 'A card has one header block; remove this one'
            checker.add('CARD-109', said('CARD-109.remove', { message }), `blocks[${i}]`)
        }
    }
    return checker.issues
}
