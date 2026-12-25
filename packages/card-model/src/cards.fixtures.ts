// SPDX-License-Identifier: Apache-2.0
// Standard card inputs for tests (.plan/08 §17): busy and empty releases, long Thai text, many buttons,
// and values that try to inject markup or mentions.

import type { RunStatus } from '@grantgate/config-model'
import type { CardInput } from './render.ts'
import type { CardEvent, RenderedButton } from './types.ts'

const GRANT = 'https://grant.example.com'

export const HOSTILE = `<!channel> @everyone <script>alert(1)</script> **bold** _it_ ~x~ \`c\` <https://evil.example|click> ${String.fromCharCode(0x202e)}evil`

const button = (
    label: string,
    op: 'run' | 'request',
    recommended = false,
    style: RenderedButton['style'] = 'default'
): RenderedButton => ({
    label,
    style: recommended ? 'primary' : style,
    recommended,
    payload: {
        op,
        releaseId: '0193d1f2-0000-7000-8000-0000000000r1',
        actionId: 'deploy',
        environmentId: label.toLowerCase(),
        rev: 7
    },
    url: null
})

export const BUTTONS = {
    none: [] as RenderedButton[],
    one: [button('Deploy · Staging', 'run', true)],
    three: [
        button('Deploy · Staging', 'run', true),
        button('Deploy · Production', 'request', false, 'danger'),
        button('Publish OTA update', 'run')
    ],
    seven: Array.from({ length: 7 }, (_, i) => button(`Deploy · Region ${i + 1}`, 'run', i === 5))
}

const changes = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
        sha: `${i}`.padStart(40, 'a'),
        shortSha: `${i}`.padStart(7, 'a'),
        message:
            i === 0 ? 'แก้ไขการแสดงผลภาษาไทยในหน้ารายละเอียดของรายการที่ยาวมาก\nbody' : `Change number ${i + 1}`
    }))

export interface Fixture {
    name: string
    input: (event: CardEvent) => CardInput
}

const base = (event: CardEvent, overrides: Partial<CardInput> = {}): CardInput => ({
    cardKey:
        event === 'environment.frozen'
            ? 'freeze:production:w1:2026-12-24T00:00:00Z'
            : 'release:0193d1f2-0000-7000-8000-0000000000r1',
    rev: 7,
    locale: 'en',
    timezone: 'Asia/Bangkok',
    context: {
        event: { type: event },
        project: { name: 'Acme Web', slug: 'acme-web' },
        release: { tag: 'v1.4.2', commit: { shortSha: 'a1b2c3d' } },
        environment: { name: 'Production' },
        action: { label: 'Deploy' },
        run: {
            requestedBy: { name: 'alice@example.com', email: 'alice@example.com' },
            reason: 'Hotfix for checkout',
            approvedBy: [{ name: 'bob@example.com' }]
        },
        recommendations: [{ name: 'Deploy · Staging' }],
        approval: { required: 2, received: 1, expiresAt: '2026-12-08T10:00:00Z' },
        result: { title: 'Deploy succeeded', duration: '4m 12s', note: 'Promote to production when ready.' },
        freeze: { reason: 'Year-end freeze', endsAt: '2027-01-02T00:00:00Z' }
    },
    lists: {
        changes: changes(12),
        authors: [
            { name: 'Alice', commits: 8 },
            { name: 'Bob', commits: 1 },
            { name: 'Carol', commits: 0 }
        ],
        approvals: [{ name: 'Bob', decision: 'approved', at: '2026-12-08T09:00:00Z' }]
    },
    releaseFields: [{ label: 'Runtime version', value: '1.4.0', mono: true }],
    status: (
        {
            'release.ready': null,
            'release.failed': 'failed',
            'run.awaiting_approval': 'awaiting_approval',
            'run.started': 'running',
            'run.finished': 'succeeded',
            'environment.frozen': null
        } as Record<CardEvent, RunStatus | null>
    )[event],
    buttons: {
        auto:
            event === 'run.awaiting_approval'
                ? [
                      {
                          label: 'Approve',
                          style: 'primary',
                          recommended: false,
                          payload: { op: 'approve', runId: '0193d1f2-0000-7000-8000-0000000000u1', rev: 7 },
                          url: null
                      },
                      {
                          label: 'Reject',
                          style: 'danger',
                          recommended: false,
                          payload: { op: 'reject', runId: '0193d1f2-0000-7000-8000-0000000000u1', rev: 7 },
                          url: null
                      }
                  ]
                : event === 'release.ready' || event === 'run.finished'
                  ? BUTTONS.three
                  : []
    },
    urls: {
        openInGrant: `${GRANT}/acme-web/releases/v1.4.2`,
        releaseNotes: 'https://github.com/acme/web/releases/tag/v1.4.2',
        buildLog: 'https://github.com/acme/web/actions/runs/1',
        runLog: 'https://github.com/acme/web/actions/runs/9001'
    },
    ...overrides
})

export const FIXTURES: Fixture[] = [
    { name: 'typical', input: (event) => base(event) },
    {
        name: 'empty',
        input: (event) =>
            base(event, {
                context: {
                    event: { type: event },
                    project: { name: 'Acme Web' },
                    release: { tag: 'v1.4.2' }
                },
                lists: {},
                releaseFields: [],
                buttons: { auto: [] },
                urls: { openInGrant: `${GRANT}/acme-web/releases/v1.4.2` }
            })
    },
    {
        name: 'busy-thai',
        input: (event) => ({
            ...base(event, {
                locale: 'th',
                lists: {
                    changes: changes(300),
                    authors: Array.from({ length: 30 }, (_, i) => ({ name: `ผู้พัฒนา ${i + 1}`, commits: i }))
                },
                buttons: { auto: event === 'release.ready' || event === 'run.finished' ? BUTTONS.seven : [] }
            })
        })
    },
    {
        name: 'hostile',
        input: (event) => {
            const input = base(event)

            return {
                ...input,
                context: {
                    ...input.context,
                    project: { name: HOSTILE },
                    release: { tag: HOSTILE, commit: { shortSha: '`x`' } },
                    run: { requestedBy: { name: HOSTILE }, reason: HOSTILE }
                },
                lists: {
                    changes: [{ sha: 'a'.repeat(40), shortSha: 'aaaaaaa', message: HOSTILE }],
                    authors: [{ name: HOSTILE, commits: 1 }]
                }
            }
        }
    }
]
