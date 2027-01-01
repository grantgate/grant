// SPDX-License-Identifier: Apache-2.0
// The default card per event (.plan/08 §7), used when a project's `cards[]` has no entry for it and as the
// starting point in the Card Designer. Their words come from the locale's catalog (08 §15), so a Thai
// channel gets a Thai card; once a builder edits a copy, it is their text and is never translated.

import { locales, strings } from './i18n.ts'
import type { CardEvent, CardTemplate, Locale } from './types.ts'

const card = (
    event: CardEvent,
    blocks: CardTemplate['blocks'],
    updateMode: CardTemplate['updateMode'] = 'in_place'
): CardTemplate => ({
    event,
    channel: null,
    releaseTypes: [],
    updateMode,
    blocks
})

/**
 * The line the approval card had on how to answer it, before it had buttons. A saved copy of that card may
 * still hold it: it is left off every card drawn, where the buttons stand in its place.
 */
export const howToApprove = (locale: Locale) => approving(strings(locale).defaults.howToApprove)

const approving = (how: string) => `${how}: POST /api/v1/runs/{{ run.id }}/approve · …/reject`

/** What the Thai line was before the catalog took the dashboard's words: a saved copy may hold it. */
const EARLIER_THAI_HOW = 'อนุมัติหรือปฏิเสธด้วยเซสชันที่ลงชื่อเข้าใช้ การปฏิเสธต้องใส่ความเห็น'

/**
 * Whether a block is that line, in either language: a card written in one is also posted to channels of the
 * other, and stays written once a channel's language is changed, or the words of the language are.
 */
export const isHowToApprove = (block: { type?: unknown; text?: unknown }) =>
    block.type === 'context' &&
    (block.text === approving(EARLIER_THAI_HOW) ||
        locales().some((locale) => block.text === howToApprove(locale)))

export function defaultCards(locale: Locale): Record<CardEvent, CardTemplate> {
    const { events, defaults: t } = strings(locale)

    return {
        'release.ready': card('release.ready', [
            {
                type: 'header',
                title: events['release.ready'],
                subtitle: '{{ project.name }} · {{ release.tag }}'
            },
            {
                type: 'facts',
                includeReleaseFields: true,
                items: [
                    { label: t.commit, value: '{{ release.commit.shortSha }}', mono: true },
                    { label: t.recommended, value: '{{ recommendations | join }}' }
                ]
            },
            { type: 'list', title: t.authors, source: 'authors', maxItems: 10 },
            {
                type: 'collapsible',
                title: t.changes,
                countSource: 'changes',
                preview: 0,
                blocks: [{ type: 'list', source: 'changes', maxItems: 50 }]
            },
            { type: 'actions', items: 'auto' },
            { type: 'links', items: ['release_notes', 'build_log', 'open_in_grant'] }
        ]),
        'release.failed': card('release.failed', [
            {
                type: 'header',
                title: events['release.failed'],
                subtitle: '{{ project.name }} · {{ release.tag }}'
            },
            { type: 'status' },
            { type: 'text', text: t.nothingPublished },
            { type: 'links', items: ['build_log', 'open_in_grant'] }
        ]),
        'run.awaiting_approval': card('run.awaiting_approval', [
            {
                type: 'header',
                title: `${t.approvalNeeded}: {{ action.label }}`,
                subtitle: '{{ project.name }} · {{ release.tag }} · {{ environment.name }}'
            },
            { type: 'status', text: `{{ approval.received }} ${t.of} {{ approval.required }}` },
            // Why a request ended with nothing run; empty, and so left out, while it is not so.
            { type: 'text', text: '{{ result.error }}' },
            {
                type: 'facts',
                items: [
                    { label: t.requestedBy, value: '{{ run.requestedBy.name }}' },
                    { label: t.reason, value: '{{ run.reason }}' },
                    { label: t.expires, value: "{{ approval.expiresAt | date('datetime') }}" }
                ]
            },
            { type: 'list', title: t.decisions, source: 'approvals', maxItems: 5 },
            { type: 'actions', items: 'auto' },
            { type: 'links', items: ['open_in_grant'] }
        ]),
        'run.started': card('run.started', [
            {
                type: 'header',
                title: '{{ action.label }}: {{ release.tag }}',
                subtitle: '{{ project.name }} · {{ environment.name }}'
            },
            { type: 'status' },
            {
                type: 'facts',
                items: [
                    { label: t.startedBy, value: '{{ run.requestedBy.name }}' },
                    { label: t.approvedBy, value: '{{ run.approvedBy | join }}' }
                ]
            },
            { type: 'context', text: t.outcomeReplaces },
            { type: 'actions', items: 'auto' },
            { type: 'links', items: ['run_log', 'open_in_grant'] }
        ]),
        'run.finished': card('run.finished', [
            {
                type: 'header',
                title: '{{ result.title }}: {{ release.tag }}',
                subtitle: '{{ project.name }} · {{ environment.name }}'
            },
            { type: 'status' },
            // Why it did not succeed and what to do next; left out of a success.
            { type: 'text', text: '{{ result.error }}' },
            {
                type: 'facts',
                items: [
                    { label: t.requestedBy, value: '{{ run.requestedBy.name }}' },
                    { label: t.duration, value: '{{ result.duration }}' },
                    { label: t.next, value: '{{ result.note }}' }
                ]
            },
            { type: 'actions', items: 'auto' },
            { type: 'links', items: ['run_log', 'open_in_grant'] }
        ]),
        'environment.frozen': card(
            'environment.frozen',
            [
                {
                    type: 'header',
                    title: `{{ environment.name }} ${t.isFrozen}`,
                    subtitle: '{{ project.name }}'
                },
                {
                    type: 'facts',
                    items: [
                        { label: t.reason, value: '{{ freeze.reason }}' },
                        { label: t.until, value: "{{ freeze.endsAt | date('datetime') }}" }
                    ]
                },
                { type: 'context', text: t.deploysPaused },
                { type: 'links', items: ['open_in_grant'] }
            ],
            'new'
        )
    }
}

/** The English defaults. */
export const DEFAULT_CARDS: Record<CardEvent, CardTemplate> = defaultCards('en')
