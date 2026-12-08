// SPDX-License-Identifier: Apache-2.0
// The default card per event (.plan/08 §7), used when a project's `cards[]` has no entry for it and as the
// starting point in the Card Designer.

import type { CardEvent, CardTemplate } from './types.ts'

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

export const DEFAULT_CARDS: Record<CardEvent, CardTemplate> = {
    'release.ready': card('release.ready', [
        { type: 'header', title: 'Release ready', subtitle: '{{ project.name }} · {{ release.tag }}' },
        {
            type: 'facts',
            includeReleaseFields: true,
            items: [
                { label: 'Commit', value: '{{ release.commit.shortSha }}', mono: true },
                { label: 'Recommended', value: '{{ recommendations | join }}' }
            ]
        },
        { type: 'list', title: 'Authors', source: 'authors', maxItems: 10 },
        {
            type: 'collapsible',
            title: 'Changes',
            countSource: 'changes',
            preview: 0,
            blocks: [{ type: 'list', source: 'changes', maxItems: 50 }]
        },
        { type: 'actions', items: 'auto' },
        { type: 'links', items: ['release_notes', 'build_log', 'open_in_grant'] }
    ]),
    'release.failed': card('release.failed', [
        { type: 'header', title: 'Release failed', subtitle: '{{ project.name }} · {{ release.tag }}' },
        { type: 'status' },
        { type: 'text', text: 'Nothing was published, so there is nothing to deploy.' },
        { type: 'links', items: ['build_log', 'open_in_grant'] }
    ]),
    'run.awaiting_approval': card('run.awaiting_approval', [
        {
            type: 'header',
            title: 'Approval needed: {{ action.label }}',
            subtitle: '{{ project.name }} · {{ release.tag }} · {{ environment.name }}'
        },
        { type: 'status', text: '{{ approval.received }} of {{ approval.required }}' },
        {
            type: 'facts',
            items: [
                { label: 'Requested by', value: '{{ run.requestedBy.email }}' },
                { label: 'Reason', value: '{{ run.reason }}' },
                { label: 'Expires', value: "{{ approval.expiresAt | date('datetime') }}" }
            ]
        },
        { type: 'list', title: 'Decisions', source: 'approvals', maxItems: 5 },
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
                { label: 'Started by', value: '{{ run.requestedBy.email }}' },
                { label: 'Approved by', value: '{{ run.approvedBy | join }}' }
            ]
        },
        { type: 'context', text: 'The outcome replaces this card.' },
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
        {
            type: 'facts',
            items: [
                { label: 'Requested by', value: '{{ run.requestedBy.email }}' },
                { label: 'Duration', value: '{{ result.duration }}' },
                { label: 'Next', value: '{{ result.note }}' }
            ]
        },
        { type: 'actions', items: 'auto' },
        { type: 'links', items: ['run_log', 'open_in_grant'] }
    ]),
    'environment.frozen': card(
        'environment.frozen',
        [
            { type: 'header', title: '{{ environment.name }} is frozen', subtitle: '{{ project.name }}' },
            {
                type: 'facts',
                items: [
                    { label: 'Reason', value: '{{ freeze.reason }}' },
                    { label: 'Until', value: "{{ freeze.endsAt | date('datetime') }}" }
                ]
            },
            { type: 'context', text: 'Deploys to this environment are paused until then.' },
            { type: 'links', items: ['open_in_grant'] }
        ],
        'new'
    )
}
