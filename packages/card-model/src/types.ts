// SPDX-License-Identifier: Apache-2.0
// Card templates, the platform-neutral card they render to, and buttons (.plan/08 §3). Platform renderers
// turn a CardDocument into a message; nothing here knows a platform.

import type { ActionStyle, CardEvent, CardUpdateMode, RunStatus } from '@grantgate/config-model'
import type { Words } from '@grantgate/words'

export type { CardEvent }
export type Template = string
/** What a button on a card does (08 §9.1). */
export const BUTTON_OPS = ['run', 'request', 'approve', 'reject', 'cancel'] as const
export type ButtonOp = (typeof BUTTON_OPS)[number]
export type ListSource = 'changes' | 'authors' | 'pullRequests' | 'approvals' | 'custom'
export type LinkKind = 'release_notes' | 'build_log' | 'run_log' | 'open_in_grant'
export type Locale = 'en' | 'th'

export const BLOCK_KINDS = [
    'header',
    'status',
    'text',
    'facts',
    'list',
    'collapsible',
    'divider',
    'image',
    'context',
    'actions',
    'links'
] as const
export type BlockKind = (typeof BLOCK_KINDS)[number]

export interface CardTemplate {
    event: CardEvent
    channel: string | null
    /** Empty means every release type (03 D-03.13). */
    releaseTypes: string[]
    updateMode: CardUpdateMode
    blocks: BlockTemplate[]
}

export interface FactTemplate {
    label: Template
    value: Template
    mono?: boolean
}

export interface ActionItem {
    op: ButtonOp
    actionId?: string
    environmentId?: string
}

export type BlockTemplate =
    | { type: 'header'; title: Template; subtitle?: Template }
    | { type: 'status'; text?: Template }
    | { type: 'text'; text: Template }
    | { type: 'facts'; items?: FactTemplate[]; includeReleaseFields?: boolean }
    | {
          type: 'list'
          title?: Template
          source: ListSource
          items?: Template[]
          item?: Template
          maxItems?: number
      }
    | {
          type: 'collapsible'
          title: Template
          countSource?: ListSource
          preview?: number
          blocks: CollapsibleChild[]
      }
    | { type: 'divider' }
    | { type: 'image'; url: Template; alt: Template }
    | { type: 'context'; text: Template }
    | { type: 'actions'; items: 'auto' | ActionItem[] }
    | { type: 'links'; items: Array<LinkKind | { label: Template; url: Template }> }

export type CollapsibleChild = Extract<BlockTemplate, { type: 'text' | 'list' | 'facts' }>

// ── Rendered ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * A run of text with one style. Builder-written markdown-lite (08 §5) becomes styles; interpolated values
 * are always plain text, so a commit message cannot add markup, links or mentions.
 */
export interface Inline {
    text: string
    bold?: true
    italic?: true
    code?: true
    /** https only. */
    href?: string
}

export type RichText = Inline[]

export interface ButtonPayload {
    op: ButtonOp
    releaseId?: string
    /**
     * The release's revision the card showed. A button on a release without it comes from an older Grant,
     * and counts as out of date: what it showed cannot be told from the release as it is now.
     */
    releaseRevision?: number
    actionId?: string
    environmentId?: string
    runId?: string
    rev: number
}

export interface RenderedButton {
    label: string
    style: ActionStyle
    recommended: boolean
    /** Null for a link button. */
    payload: ButtonPayload | null
    url: string | null
}

export interface RenderedFact {
    label: string
    value: string
    mono: boolean
    /** Set on the "More" fact that replaces facts dropped for size. */
    href?: string
}

export interface RenderedLink {
    label: string
    url: string
    kind?: LinkKind
}

export type RenderedChild =
    | { type: 'text'; text: RichText }
    | { type: 'list'; title?: string; items: RichText[]; more: number }
    | { type: 'facts'; items: RenderedFact[] }

export type RenderedBlock =
    | { type: 'header'; title: string; subtitle?: string }
    | { type: 'status'; status: RunStatus; label: string; text?: string }
    | RenderedChild
    | { type: 'collapsible'; title: string; preview: number; blocks: RenderedChild[] }
    | { type: 'divider' }
    | { type: 'image'; url: string; alt: string }
    | { type: 'context'; text: RichText }
    | { type: 'actions'; buttons: RenderedButton[] }
    | { type: 'links'; items: RenderedLink[] }

export interface CardIssue {
    code: string
    message: string
    /** What names the message, so that a page can say it in another language. */
    words?: Words | undefined
    /** Set on a template finding that is only warned of; any other stops a publish. */
    severity?: 'warning'
    /**
     * The expression engine's explanation, for whoever writes the card (the builder). It may quote what the
     * expression was given, so it is not to be logged.
     */
    detail?: string
    /** Template path, such as `blocks[2].items[0].value`. */
    path?: string
}

export interface CardDocument {
    cardKey: string
    event: CardEvent
    rev: number
    locale: Locale
    /** Release detail, Run view or Environment page: every card links back to Grant. */
    grantUrl: string
    blocks: RenderedBlock[]
    /** A plain-text summary for notifications and screen readers. */
    fallbackText: string
    warnings: CardIssue[]
}

/** What the platform renderers return. */
export interface PlatformRender<T> {
    message: T
    warnings: CardIssue[]
}
