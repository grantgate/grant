// SPDX-License-Identifier: Apache-2.0
import { renderCard } from '@grantgate/card-model'
import { bindExport, EXPORT_VERSION, readExport, SCHEMA_VERSION } from '@grantgate/config-model'
import { evaluateCondition } from '@grantgate/expression'
import { expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import { routeEvent, selectCardTemplate } from './release-card.ts'
import { finishedRunCardTiming } from './run-card-timing.ts'

it('selects and renders imported run cards for their lifecycle events', () => {
    const connection = '0193d1f2-0000-7000-8000-00000000c001'
    const connections = new Map([[connection, { kind: 'google_chat', capabilities: ['notifier'] }]])
    const read = readExport({
        kind: 'grant.project',
        exportVersion: EXPORT_VERSION,
        grantVersion: '0.1.0',
        placeholders: {
            CHAT: { type: 'connection', capability: 'notifier', connectorKind: 'google_chat' }
        },
        document: {
            schemaVersion: SCHEMA_VERSION,
            project: { slug: 'site', name: 'Site' },
            environments: [{ id: 'preview', name: 'Preview' }],
            releaseTypes: [
                {
                    id: 'web',
                    name: 'Web',
                    detection: { sources: [{ kind: 'api' }] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ],
            actions: [
                {
                    id: 'verify',
                    label: 'Verify site',
                    availability: { releaseTypes: ['web'], environments: ['preview'] },
                    executor: { kind: 'manual.checklist' }
                }
            ],
            channels: [
                { id: 'releases', kind: 'google_chat', connection: `\${CHAT}`, target: 'spaces/AAA' },
                { id: 'slow-runs', kind: 'google_chat', connection: `\${CHAT}`, target: 'spaces/BBB' }
            ],
            routing: [
                {
                    id: 'preview-lifecycle',
                    when: "event.environment.id == 'preview' && event.type in ['run.started', 'run.finished']",
                    channels: ['releases']
                },
                {
                    id: 'preview-slow-runs',
                    when: "event.environment.id == 'preview' && event.type == 'run.finished' && event.run.durationSeconds != null && event.run.durationSeconds > 240",
                    channels: ['slow-runs']
                }
            ],
            cards: [
                {
                    event: 'run.started',
                    channel: 'releases',
                    releaseTypes: ['web'],
                    blocks: [
                        { type: 'header', title: 'Started: {{ action.label }} · {{ environment.name }}' },
                        { type: 'status' },
                        { type: 'actions', items: [{ op: 'cancel' }] },
                        { type: 'links', items: ['open_in_grant'] }
                    ]
                },
                {
                    event: 'run.finished',
                    channel: 'releases',
                    releaseTypes: ['web'],
                    blocks: [
                        { type: 'header', title: 'Finished: {{ result.title }} · {{ release.tag }}' },
                        { type: 'status' },
                        { type: 'facts', items: [{ label: 'Elapsed', value: '{{ result.duration }}' }] },
                        { type: 'actions', items: 'auto' },
                        { type: 'links', items: ['open_in_grant'] }
                    ]
                }
            ]
        }
    })
    expect(read.issues).toEqual([])
    const bound = bindExport(read, { CHAT: connection }, { connections })
    expect(bound.issues).toEqual([])
    expect(bound.unboundConnections).toEqual([])
    const { config, errors } = checkConfig(bound.document, { connections, guardrails: DEFAULT_GUARDRAILS })
    expect(errors).toEqual([])
    const action = config?.actions[0]
    const environment = config?.environments[0]
    const releaseType = config?.releaseTypes[0]
    if (!config || !action || !environment || !releaseType) throw new Error('Missing imported configuration')

    const openInGrant = 'https://grant.example.test/runs/42'
    const release = { tag: 'v1.2.0' }
    const finishedAt = new Date('2026-12-16T10:00:00Z')
    const startedAt = new Date('2026-12-16T09:55:48Z')
    const atSlowThreshold = new Date('2026-12-16T09:56:00Z')
    // These are card inputs, not an exercise of the run lifecycle or delivery workers.
    for (const [type, status, start, resultTitle, title, expectedDuration, isSlow] of [
        ['run.started', 'running', startedAt, null, 'Started: Verify site · Preview', null, false],
        [
            'run.finished',
            'succeeded',
            startedAt,
            'Checks passed',
            'Finished: Checks passed · v1.2.0',
            '4m 12s',
            true
        ],
        [
            'run.finished',
            'failed',
            startedAt,
            'Checks failed',
            'Finished: Checks failed · v1.2.0',
            '4m 12s',
            true
        ],
        ['run.finished', 'failed', atSlowThreshold, '', 'Run finished', '4m 0s', false],
        [
            'run.finished',
            'dispatch_failed',
            null,
            'Dispatch refused',
            'Finished: Dispatch refused · v1.2.0',
            null,
            false
        ]
    ] as const) {
        const timing = finishedRunCardTiming(
            { startedAt: start, finishedAt: type === 'run.finished' ? finishedAt : null },
            'en'
        )
        const context = {
            event: { type, status, environment, run: timing.run },
            project: config.project,
            action,
            environment,
            release,
            run: timing.run,
            result: resultTitle === null ? null : { title: resultTitle, ...timing.result },
            now: finishedAt
        }
        expect(
            evaluateCondition(
                'event.run.durationSeconds != null && event.run.durationSeconds % 60 == 12',
                context,
                'routing.when'
            )
        ).toBe(isSlow)
        expect(
            routeEvent(config, { ...context, event: { ...context.event, environment: { id: 'other' } } })
        ).toEqual({ channels: [], failed: [] })
        expect(
            routeEvent(config, {
                ...context,
                event: { type: 'run.awaiting_approval', status: 'awaiting_approval', environment }
            })
        ).toEqual({ channels: [], failed: [] })
        const routed = routeEvent(config, context)
        expect(routed.failed).toEqual([])
        expect(routed.channels).toMatchObject([
            { id: 'releases', connection, target: 'spaces/AAA' },
            ...(isSlow ? [{ id: 'slow-runs', connection, target: 'spaces/BBB' }] : [])
        ])
        const channel = routed.channels[0]
        if (!channel) throw new Error(`Missing notification channel for ${type}`)
        const template = selectCardTemplate(config, type, channel, releaseType.id)
        expect(template).toMatchObject({ channel: 'releases', releaseTypes: ['web'] })
        expect(template.blocks).toContainEqual({
            type: 'actions',
            items: type === 'run.started' ? [{ op: 'cancel' }] : 'auto'
        })
        const card = renderCard(template, {
            cardKey: 'run:42',
            rev: 1,
            status,
            context,
            urls: { openInGrant }
        })
        expect(card.event).toBe(type)
        expect(card.warnings).toEqual([])
        expect(card.blocks).toMatchObject([
            { type: 'header', title },
            { type: 'status', status },
            ...(expectedDuration
                ? [{ type: 'facts', items: [{ label: 'Elapsed', value: expectedDuration }] }]
                : []),
            { type: 'links', items: [{ kind: 'open_in_grant', url: openInGrant }] }
        ])
    }
})
