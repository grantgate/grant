// SPDX-License-Identifier: Apache-2.0
// A project, a release and a run on it, as the run card tests show them.
import { type ProjectConfig, parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import type { ReleaseRecord } from './ports.ts'
import type { KeptChange } from './release-changes.ts'
import type { ReportedWords } from './run-callback.ts'
import {
    type CardDecision,
    type CardPerson,
    type RunCardFacts,
    type RunCardPeople,
    type RunCardPlacement,
    type RunCardRun,
    runCardPlacements
} from './run-card.ts'
import type { RunReleaseSnapshot } from './run-release-snapshot.ts'

const CONNECTION = '0193d1f2-0000-7000-8000-00000000c001'

export const TOKEN = `ghp_${'a'.repeat(36)}`

export type Change = (document: Record<string, any>) => void

export function configOf(change: Change = () => {}): ProjectConfig {
    const document: Record<string, any> = {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web', defaultChannel: 'releases', timezone: 'Asia/Bangkok' },
        environments: [{ id: 'production', name: 'Production', protected: true }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web app',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } },
                fields: [
                    { key: 'image', label: 'Image', type: 'image_ref' },
                    { key: 'track', label: 'Track', type: 'text' }
                ]
            }
        ],
        actions: [
            {
                id: 'ship',
                label: 'Deploy',
                availability: { releaseTypes: ['web'], environments: ['production'] },
                inputs: [{ key: 'ticket', label: 'Ticket', type: 'text' }],
                executor: { kind: 'manual.checklist' }
            }
        ],
        channels: [
            { id: 'releases', kind: 'google_chat', connection: CONNECTION, target: 'spaces/AAA' },
            { id: 'oncall', kind: 'google_chat', connection: CONNECTION, target: 'spaces/BBB', locale: 'th' },
            { id: 'audit', kind: 'google_chat', connection: CONNECTION, target: 'spaces/CCC' }
        ]
    }

    change(document)
    const parsed = parseConfig(document)

    if (!parsed.config) {
        throw new Error(JSON.stringify(parsed.issues))
    }

    return parsed.config
}

/** A time on the day of the tests. */
export const at = (time: string) => new Date(`2026-12-11T${time}${time.length > 5 ? '' : ':00'}Z`)

export const keptChange = (at: number, overrides: Partial<KeptChange> = {}): KeptChange => ({
    sha: at.toString(16).padStart(40, '0'),
    message: `Change ${at}`,
    authorName: 'Ann',
    authorLogin: null,
    prNumber: at,
    prUrl: null,
    issueKeys: [],
    committedAt: null,
    ...overrides
})

export const release = (overrides: Partial<ReleaseRecord> = {}): ReleaseRecord => ({
    id: '0193d1f2-0000-7000-8000-0000000000e1',
    orgId: '0193d1f2-0000-7000-8000-0000000000a1',
    projectId: '0193d1f2-0000-7000-8000-0000000000b1',
    releaseTypeId: 'web',
    authors: [],
    changes: [],
    changesCount: 0,
    buildUrl: null,
    tag: 'v1.4.2',
    version: { scheme: 'semver', raw: '1.4.2', major: 1, minor: 4, patch: 2, prerelease: [], build: [] },
    versionSort: 's:1',
    commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    ref: 'main',
    url: null,
    status: 'ready',
    source: 'api',
    fields: { image: 'ghcr.io/acme/web:1.4.2', track: 'stable' },
    revision: 1,
    configRevisionId: '0193d1f2-0000-7000-8000-0000000000c1',
    announcedBy: 'token:t1',
    ...{ supersededBy: null, enrichedAt: null, rowVersion: 1, buildPending: false, buildAttempt: null },
    ...{ readyAt: at('10:00'), createdAt: at('09:00'), updatedAt: at('10:00') },
    ...overrides
})

export const alice: CardPerson = { id: 'u-alice', name: 'Alice', email: 'alice@acme.test' }
export const bob: CardPerson = { id: 'u-bob', name: 'Bob', email: null }
export const nameless: CardPerson = { id: 'u-carol', name: ' ', email: 'carol@acme.test' }
/** Grant no longer has them. */
export const gone: CardPerson = { id: null, name: null, email: null }

export const approval = (person: CardPerson, more: Partial<CardDecision> = {}): CardDecision => ({
    ...person,
    decision: 'approved',
    at: at('10:05'),
    counts: true,
    ...more
})

export const run = (overrides: Partial<RunCardRun> = {}): RunCardRun => ({
    id: '0193d1f2-0000-7000-8000-0000000000f1',
    number: 7,
    status: 'awaiting_approval',
    source: 'web',
    actionId: 'ship',
    environmentId: 'production',
    releaseRevision: 1,
    reason: 'Hotfix for checkout',
    approvalsRequired: 2,
    // What was sent, or ended some other way than these, had its approvals.
    queued:
        overrides.sent === true ||
        !['awaiting_approval', 'rejected', 'expired', 'cancelled'].includes(
            overrides.status ?? 'awaiting_approval'
        ),
    expiresAt: new Date('2026-12-12T10:00:00Z'),
    sent: false,
    externalUrl: null,
    result: null,
    startedAt: null,
    finishedAt: null,
    ...overrides
})

/** A run that has finished after 4m 12s. */
export const finished = (overrides: Partial<RunCardRun> = {}) =>
    run({
        status: 'succeeded',
        sent: true,
        startedAt: at('10:10'),
        finishedAt: at('10:14:12'),
        ...overrides
    })

export const people = (overrides: Partial<RunCardPeople> = {}): RunCardPeople => ({
    requester: alice,
    decisions: [approval(bob)],
    endedBy: null,
    ...overrides
})

export interface Options {
    run?: RunCardRun
    people?: RunCardPeople
    release?: ReleaseRecord
    snapshot?: RunReleaseSnapshot
    config?: ProjectConfig
    admitted?: ProjectConfig
    /** Which of the run's placements; the release card's when it has two. */
    card?: RunCardPlacement['card']
    reported?: ReportedWords
    expiredBy?: string
    deploymentRuns?: RunCardFacts['deploymentRuns']
}

export function factsOf(options: Options = {}): RunCardFacts {
    const config = options.config ?? configOf()
    const current = options.run ?? run()
    const placements = runCardPlacements(current)
    const placement = placements.find((each) => each.card === options.card) ?? placements.at(-1)

    if (!placement) throw new Error('The run is shown on no card')

    return {
        run: current,
        placement,
        people: options.people ?? people(),
        release: options.release ?? release(),
        deploymentRuns: options.deploymentRuns ?? [],
        snapshot: options.snapshot,
        reported: options.reported,
        expiredBy: options.expiredBy,
        project: { id: '0193d1f2-0000-7000-8000-0000000000b1', slug: 'web', name: 'Web' },
        config,
        admitted: options.admitted ?? config,
        baseUrl: 'https://grant.example.com/',
        orgId: 'org-1',
        now: at('11:00')
    }
}
