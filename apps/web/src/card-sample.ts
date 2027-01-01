// SPDX-License-Identifier: Apache-2.0
// What a card is drawn from on the Cards page (.plan/08 §6): a made-up release, and for a run's events a
// made-up run of it, that fit the project's release type, fields, environments and actions. The server builds
// a card's input in `core` from rows the browser does not have; `card-sample.test.ts` holds what is made here
// to what `core` makes of the same release and run.

import {
    type BlockTemplate,
    buttonLabels,
    type CardInput,
    type CardTemplate,
    decisionButtons,
    defaultCards,
    defaultRunTitle,
    isHowToApprove,
    type Locale,
    type RenderedButton,
    renderCard,
    strings,
    validateCardTemplate
} from '@grantgate/card-model'
import { LIMITS, RELEASE_STATUSES } from '@grantgate/config-model'
import { MAX_FACT_CHANGES, render, stringify } from '@grantgate/expression'
import { alsoKeys, environmentsOf, guardsAt, type Place } from './action-facts.ts'
import type { ReleaseChangeView, ReleaseDeployments, ReleaseView } from './api.ts'
import { hasButtons, isPosted, itemsAt, type PostedEvent } from './card-facts.ts'
import { isItemList, isObject, member } from './draft-document.ts'
import { textOf } from './environment-facts.ts'

type Item = Record<string, unknown>

/** What a preview is drawn for. */
export interface Sampled {
    /** The draft, of any shape. */
    document: unknown
    project: string
    event: PostedEvent
    /** The project's card in force; Grant's own where there is none. */
    card: Item | undefined
    channel: Item | undefined
    type: Item | undefined
    /** Where the dashboard is, for "Open in Grant". */
    baseUrl: string
    /** The project's organization, which a card's address names. */
    orgId: string
    now: Date
    /** A release of the project to draw in the place of the made-up one. */
    release?: ReleaseFacts | undefined
}

/** What a card is drawn from of a release: what its row holds. */
export interface ReleaseFacts {
    id: string
    releaseTypeId: string
    tag: string
    status: ReleaseView['status']
    revision: number
    source: string
    url: string | null
    buildUrl: string | null
    createdAt: Date
    version: {
        scheme: 'semver' | 'calver' | 'regex' | 'none'
        raw: string
        major?: number
        minor?: number
        patch?: number
        prerelease: string[]
        build: string[]
    }
    commitSha: string | null
    ref: string | null
    buildPending?: boolean
    fields: Record<string, unknown>
    authors: Array<{ name: string; commits: number }>
    changes: Array<{
        sha: string
        message: string
        authorName: string | null
        authorLogin: string | null
        prNumber: number | null
        prUrl: string | null
        issueKeys: string[]
        committedAt: Date | null
    }>
    changesCount: number
    /** Where it has been deployed, as the API says; a made-up release has been nowhere. */
    deployments?: ReleaseDeployments | undefined
}

const MINUTE = 60_000
/** How long the sample run took: 3 minutes 12 seconds, as `core` words it. */
const DURATION = { seconds: 192n, en: '3m 12s', th: '3 นาที 12 วิ' }

export const sampleLocale = (channel: Item | undefined): Locale => (channel?.locale === 'th' ? 'th' : 'en')

/** By `order`, and as the document has them where it says none. */
export const inOrder = (items: Item[]) =>
    items.toSorted(
        (a, b) => (typeof a.order === 'number' ? a.order : 0) - (typeof b.order === 'number' ? b.order : 0)
    )

/** A tag the type's pattern takes, where it is a glob that says enough; else a plain one. */
function sampleTag(type: Item | undefined) {
    const pattern = member(member(type, 'matching'), 'tagPattern')
    const value = textOf(member(pattern, 'value'))

    return member(pattern, 'syntax') !== 'regex' && /^[^[{]*\*[^[*{]*$/.test(value)
        ? value.replace('*', '1.4.2').replaceAll('?', '1')
        : 'v1.4.2'
}

function sampleVersion(type: Item | undefined, tag: string) {
    const scheme = textOf(member(member(type, 'version'), 'scheme')) || 'semver'
    const none = scheme === 'none'

    return {
        scheme: scheme as 'semver' | 'calver' | 'regex' | 'none',
        raw: none ? tag : '1.4.2',
        ...(!none && { major: 1, minor: 4, patch: 2 }),
        prerelease: [] as string[],
        build: [] as string[]
    }
}

function sampleValue(field: Item, now: Date) {
    const options = Array.isArray(field.options) ? field.options : []

    switch (field.type) {
        case 'url':
            return `https://example.com/${textOf(field.key)}`
        case 'number':
            return 42
        case 'enum':
            return textOf(options[0]) || 'sample'
        case 'image_ref':
            return 'registry.example.com/app:1.4.2'
        case 'json':
            return { sample: true }
        case 'datetime':
            return now.toISOString()
        default:
            return 'Sample text'
    }
}

const PEOPLE = {
    requester: { id: 'sample-alex', name: 'Alex Kim', email: 'alex@example.com' }
}

const CHANGES = [
    { message: 'Fix sign-in on small screens', author: 'Alex Kim', pr: 128 },
    { message: 'Show the total before payment', author: 'Sam Lee', pr: 127 },
    { message: 'Update the Thai wording of receipts', author: 'Alex Kim', pr: 125 },
    { message: 'Cache the product list', author: 'Alex Kim', pr: null }
]

/**
 * A release of the project as the API shows it. It does not hold the parts of the version a tag was read to,
 * so those are left empty.
 */
export function releaseFromApi(
    release: ReleaseView,
    changes: readonly ReleaseChangeView[],
    type: Item | undefined,
    deployments?: ReleaseDeployments
): ReleaseFacts {
    const scheme = textOf(member(member(type, 'version'), 'scheme')) || 'semver'

    return {
        id: release.id,
        releaseTypeId: release.type,
        tag: release.tag,
        status: release.status,
        revision: release.revision,
        source: release.source,
        url: release.url,
        buildUrl: release.buildUrl,
        createdAt: new Date(release.createdAt),
        version: {
            scheme: scheme as ReleaseFacts['version']['scheme'],
            raw: release.version,
            prerelease: [],
            build: []
        },
        commitSha: release.commitSha,
        ref: release.ref,
        fields: release.fields,
        authors: release.authors,
        changes: changes.map((change) => ({
            sha: change.sha,
            message: change.message,
            authorName: change.author?.name ?? null,
            authorLogin: change.author?.login ?? null,
            prNumber: change.pr,
            prUrl: change.prUrl,
            issueKeys: change.issues,
            committedAt: change.committedAt === null ? null : new Date(change.committedAt)
        })),
        changesCount: release.changesCount,
        deployments
    }
}

/** The release that is made up. */
export function sampleRelease(type: Item | undefined, event: PostedEvent, now: Date): ReleaseFacts {
    const tag = sampleTag(type)
    const fields = Object.fromEntries(
        itemsAt(type, 'fields')
            .filter((field) => textOf(field.key) !== '')
            .map((field) => [textOf(field.key), sampleValue(field, now)])
    )

    return {
        id: 'sample',
        releaseTypeId: textOf(type?.id),
        tag,
        status: event === 'release.failed' ? ('failed' as const) : ('ready' as const),
        revision: 1,
        source: 'api' as const,
        url: 'https://example.com/releases/1.4.2',
        buildUrl: 'https://example.com/builds/42',
        createdAt: new Date(now.getTime() - 20 * MINUTE),
        version: sampleVersion(type, tag),
        commitSha: '8f14e45fceea167a5a36dedd4bea2543c1d0e9b7',
        ref: 'refs/heads/main',
        buildPending: false,
        fields,
        authors: [
            { name: 'Alex Kim', commits: 3 },
            { name: 'Sam Lee', commits: 1 }
        ],
        changes: CHANGES.map((change, at) => ({
            sha: `${at + 1}a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b`,
            message: change.message,
            authorName: change.author,
            authorLogin: null,
            prNumber: change.pr,
            prUrl: null,
            issueKeys: [] as string[],
            committedAt: null
        })),
        changesCount: CHANGES.length
    }
}

const availability = (action: Item, name: string) => {
    const list = member(member(action, 'availability'), name)

    return Array.isArray(list) ? list : undefined
}

/** The environments an action runs in: none for one that runs in no environment. */
export const runsIn = (action: Item) => availability(action, 'environments') ?? []

/** What `card-model` checks a card's references against. */
export function cardRefs(document: unknown) {
    const actions = itemsAt(document, 'actions')

    return {
        actions: actions.map((action) => textOf(action.id)),
        environments: itemsAt(document, 'environments').map((each) => textOf(each.id)),
        actionEnvironments: new Map(
            actions.map((action) => [
                textOf(action.id),
                runsIn(action).filter((id) => typeof id === 'string')
            ])
        )
    }
}

/** Whether a button chosen on the card is left off for want of an environment, as `card-model` says. */
export function leftOff(document: unknown, card: Item | undefined, event: PostedEvent) {
    const blocks = card && hasButtons(event) && isItemList(card.blocks) ? card.blocks : undefined

    return (
        blocks !== undefined &&
        validateCardTemplate({ event, blocks: blocks as never }, cardRefs(document)).some(
            ({ code }) => code === 'CARD-110'
        )
    )
}

/** The actions that can run a release of the type, in whatever status, in the order they are shown. */
const runnable = (document: unknown, type: Item | undefined) =>
    inOrder(itemsAt(document, 'actions')).filter(
        (action) =>
            textOf(action.id) !== '' && availability(action, 'releaseTypes')?.includes(type?.id) === true
    )

/** The status a release is in as the action runs it: ready, where it runs one that is. */
function statusFor(action: Item) {
    const statuses = availability(action, 'releaseStatuses') ?? ['ready']

    return statuses.includes('ready') ? 'ready' : RELEASE_STATUSES.find((status) => statuses.includes(status))
}

/** The actions that can run a ready release of the type, which a release's card has buttons for. */
const actionsFor = (document: unknown, type: Item | undefined) =>
    runnable(document, type).filter((action) => statusFor(action) === 'ready')

/**
 * A button for each action in each environment it runs in, as a ready release's card offers them. Which of
 * them a real card has is for the actions and the rules to say, which only the server judges.
 */
export function sampleButtons(document: unknown, type: Item | undefined): NonNullable<CardInput['buttons']> {
    const actions = actionsFor(document, type)
    const places = [...inOrder(itemsAt(document, 'environments')), undefined]
    const offered = places.flatMap((place) =>
        actions
            .filter((action) => {
                const runs = runsIn(action)

                return place ? runs.includes(place.id) : runs.length === 0
            })
            .map((action) => ({ action, place }))
    )
    const labels = buttonLabels(
        offered.map(({ action, place }) => {
            // The environment is named only where the card has the action for more than one.
            const several = offered.filter((other) => other.action === action).length > 1

            return {
                action: textOf(action.label) || textOf(action.id),
                environment: place && several ? textOf(place.name) || textOf(place.id) : null
            }
        })
    )
    const auto = offered.map(({ action, place }, at): RenderedButton => {
        const style = action.style === 'primary' || action.style === 'danger' ? action.style : 'default'

        return {
            label: labels[at] as string,
            style,
            recommended: false,
            payload: {
                op: 'run',
                actionId: textOf(action.id),
                ...(place && { environmentId: textOf(place.id) }),
                rev: 1
            },
            url: null
        }
    })

    return {
        auto,
        resolve: ({ op, actionId, environmentId }) => {
            const action = actions.find((each) => each.id === actionId)
            const runs = action && runsIn(action)

            if ((op !== 'run' && op !== 'request') || !runs) return undefined
            // An item naming no environment means the action's only one, never one of several.
            if (environmentId === undefined && runs.length > 1) return undefined

            const wanted = environmentId ?? runs[0]

            return auto.find(
                ({ payload }) => payload?.actionId === actionId && payload?.environmentId === wanted
            )
        }
    }
}

/** A run in no environment asks nothing of one. */
const NOWHERE: Place = { id: '', name: '', color: 'gray', protected: false }

/**
 * The action and environment the made-up run is of, the status of its release and the approvals it waits for.
 * One of a ready release where there is one, and of those one that asks for an approval; for the card that
 * asks, one that asks comes first, then one that office hours make ask. No action: no such run can happen.
 */
export function sampleRunPlace(document: unknown, type: Item | undefined, asking = false) {
    const environments = inOrder(itemsAt(document, 'environments'))
    const places = environmentsOf(document)
    const can = runnable(document, type).flatMap((action) => {
        const status = statusFor(action)
        const runs = runsIn(action)
        const at = runs.length ? environments.filter((each) => runs.includes(each.id)) : [undefined]

        return (status ? at : []).map((environment) => {
            const place = places.find((each) => each.id === environment?.id) ?? NOWHERE
            const asks = guardsAt(action, place).approvals

            return {
                action,
                environment,
                status: status as string,
                approvals: Number.isSafeInteger(asks) && asks > 0 ? asks : 0,
                /** Whether office hours ask for an approval outside them, where nothing else does. */
                hours: alsoKeys(action, document, [place]).includes('hours')
            }
        })
    })
    const worth = ({ status, approvals, hours }: (typeof can)[number]) => {
        const ready = status === 'ready' ? 1 : 0
        const asks = approvals > 0 ? 2 : hours ? 1 : 0

        return asking ? asks * 2 + ready : ready * 4 + asks
    }
    // The first of those worth the most, in the order of the actions and their environments.
    const [best] = can.toSorted((a, b) => worth(b) - worth(a))
    const none = { action: undefined, environment: environments[0], status: 'ready', approvals: 0 }

    return { ...(best ?? none), hours: can.some((each) => each.hours) }
}

/** Who has approved the made-up run, as many as it takes. */
export const APPROVERS = ['Sam Lee', 'Kim Park', 'Jo Chan', 'Noor Ali', 'Ana Cruz']

/** As `core` cuts a text of a result before a card's template reads it. */
const cut = (text: string, limit: number) => Array.from(text).slice(0, limit).join('')

/** A text of an action's result, as a finished run's card renders it; empty where it cannot be. */
function resultText(source: unknown, activation: Record<string, unknown>, timezone: string | undefined) {
    if (typeof source !== 'string' || source === '') return ''

    const { value, error } = render(source, activation, {
        context: 'result',
        target: 'text',
        ...(timezone && { timezone }),
        strict: false
    })

    return error || value === null || value === undefined ? '' : stringify(value as never).trim()
}

/** What the card of an event is rendered with, made up to fit the project. */
export function sampleInput(sampled: Omit<Sampled, 'card'>): CardInput {
    const { document, event, channel, type, now } = sampled
    const locale = sampleLocale(channel)
    // A run's card is of a release in the status the run's action takes; a real one has its own.
    const place = event.startsWith('run.')
        ? sampleRunPlace(document, type, event === 'run.awaiting_approval')
        : undefined
    const made = sampleRelease(type, event, now)
    const release = sampled.release ?? {
        ...made,
        ...(place && { status: place.status as typeof made.status })
    }
    const projectWritten = member(document, 'project')
    const timezone = textOf(channel?.timezone) || textOf(member(projectWritten, 'timezone'))
    const projectValue = {
        id: 'sample-project',
        slug: textOf(member(projectWritten, 'slug')) || sampled.project,
        name: textOf(member(projectWritten, 'name')) || sampled.project,
        timezone: textOf(member(projectWritten, 'timezone')) || null,
        vars: Object.fromEntries(
            itemsAt(document, 'variables').map((each) => [textOf(each.key), textOf(each.value)])
        )
    }
    const releaseValue = releaseNamespace(release, sampled)
    const changes = releaseValue.changes.map(({ sha, shortSha, message, author, pr, issues }) => ({
        sha,
        shortSha,
        message,
        ...(author !== null && { author }),
        ...(pr !== null && { pr }),
        ...(issues.length > 0 && { issues })
    }))
    const releaseFields = itemsAt(type, 'fields')
        .filter((field) => field.showOnCard !== false && Object.hasOwn(release.fields, textOf(field.key)))
        .map((field) => {
            const value = release.fields[textOf(field.key)]

            return {
                label: textOf(field.label) || textOf(field.key),
                value: typeof value === 'string' ? value : JSON.stringify(value),
                ...((field.type === 'image_ref' || field.type === 'json') && { mono: true })
            }
        })
    const inProject = `${sampled.baseUrl.replace(/\/+$/, '')}/projects/${encodeURIComponent(sampled.project)}`
    const organization = `?org=${encodeURIComponent(sampled.orgId)}`
    const releasePage = `${inProject}/releases/${release.id}${organization}`
    const shared = {
        cardKey: `release:${release.id}`,
        rev: 1,
        locale,
        ...(timezone && { timezone }),
        lists: { changes, authors: releaseValue.authors.map(({ name, commits }) => ({ name, commits })) },
        totals: { changes: release.changesCount },
        releaseFields
    }
    const urls = {
        openInGrant: releasePage,
        ...(release.url && { releaseNotes: release.url }),
        ...(release.buildUrl && { buildLog: release.buildUrl })
    }
    const inEvent = { ...releaseValue, changes: [], changesTruncated: false }
    const none = { approval: null, result: null, freeze: null }
    // A webhook cannot take a press back, so its card has no buttons (08 §10.1).
    const offered = channel?.mode === 'webhook' ? { auto: [] } : sampleButtons(document, type)

    if (event === 'release.ready' || event === 'release.failed') {
        const context = {
            event: {
                type: event,
                status: release.status,
                release: inEvent,
                environment: null,
                action: null,
                run: null,
                actor: null
            },
            project: projectValue,
            release: releaseValue,
            now,
            environment: null,
            action: null,
            run: null,
            actor: null,
            recommendations: [],
            ...none
        }

        return {
            ...shared,
            context,
            status: event === 'release.failed' ? 'failed' : null,
            buttons: event === 'release.ready' ? offered : { auto: [] },
            urls
        }
    }

    const finished = event === 'run.finished'
    const status =
        event === 'run.awaiting_approval' ? 'awaiting_approval' : finished ? 'succeeded' : 'running'
    const { action, environment, approvals } = place as NonNullable<typeof place>
    const environments = itemsAt(document, 'environments')
    const waiting = status === 'awaiting_approval'
    const startedAt = waiting ? null : new Date(now.getTime() - 4 * MINUTE)
    const finishedAt =
        finished && startedAt ? new Date(startedAt.getTime() + Number(DURATION.seconds) * 1000) : null
    const requestedBy = { name: PEOPLE.requester.name, email: PEOPLE.requester.email }
    // The card that asks is drawn even where nothing asks yet, as one approval would have it.
    const required = waiting ? Math.max(approvals, 1) : approvals
    // All but the last where it still waits.
    const approved = APPROVERS.slice(0, Math.max(waiting ? required - 1 : required, 0)).map((name, at) => ({
        name,
        email: `${name.split(' ')[0]?.toLowerCase()}@example.com`,
        at: new Date(now.getTime() - (5 + at) * MINUTE)
    }))
    const approvedBy = approved.map(({ name, email }) => ({ name, email }))
    const externalUrl = waiting ? null : 'https://example.com/runs/7'
    const environmentValue = environment
        ? {
              id: textOf(environment.id),
              name: textOf(environment.name) || textOf(environment.id),
              order: BigInt(
                  typeof environment.order === 'number' && Number.isInteger(environment.order)
                      ? environment.order
                      : environments.indexOf(environment)
              ),
              protected: environment.protected === true,
              frozen: false,
              freezeReason: null,
              locked: false,
              lockReason: null,
              withinBusinessHours: true
          }
        : null
    const actionValue = {
        id: textOf(action?.id) || 'deploy',
        label: textOf(action?.label) || textOf(action?.id) || 'Deploy',
        style: textOf(action?.style) || 'default',
        executorKind: textOf(member(member(action, 'executor'), 'kind')) || null
    }
    const runPage = `${inProject}/runs/7${organization}`
    const run = {
        id: 'sample-run',
        number: 7n,
        url: runPage,
        status,
        attempt: null,
        reason: 'Hotfix for sign-in',
        requestedBy,
        approvedBy,
        startedAt,
        finishedAt,
        durationSeconds: finishedAt ? DURATION.seconds : null,
        externalUrl
    }
    const actor = {
        id: PEOPLE.requester.id,
        ...requestedBy,
        orgRole: null,
        roles: [],
        groups: [],
        source: 'web'
    }
    const decisions = approved.map(({ name, at }) => ({ name, decision: 'approved' as const, at }))
    const scope = {
        release: releaseValue,
        environment: environmentValue,
        action: actionValue,
        run,
        actor
    }
    const texts = member(action, 'result')
    const activation = { ...scope, project: projectValue, inputs: {}, now }
    const result = finished
        ? {
              status,
              title:
                  cut(
                      resultText(member(member(texts, 'titles'), 'succeeded'), activation, timezone).replace(
                          /\s+/g,
                          ' '
                      ),
                      LIMITS.resultTitle
                  ) || defaultRunTitle(actionValue.label, 'succeeded', locale),
              note: cut(resultText(member(texts, 'note'), activation, timezone), LIMITS.resultNote) || null,
              duration: DURATION[locale],
              error: null
          }
        : null
    return {
        ...shared,
        // A run that waits has a card of its own.
        ...(waiting && { cardKey: `run:${run.id}` }),
        context: {
            event: {
                type: event,
                status,
                release: inEvent,
                environment: environmentValue,
                action: actionValue,
                run,
                actor
            },
            project: projectValue,
            ...scope,
            now,
            recommendations: [],
            approval:
                required > 0
                    ? {
                          required: BigInt(required),
                          received: BigInt(waiting ? required - 1 : required),
                          remaining: waiting ? 1n : 0n,
                          approvers: approvedBy,
                          decisions,
                          expiresAt: waiting ? new Date(now.getTime() + 24 * 60 * MINUTE) : null
                      }
                    : null,
            result,
            freeze: null
        },
        lists: {
            ...shared.lists,
            approvals: decisions.map(({ name, decision, at }, i) => ({
                name,
                email: approved[i]?.email as string,
                decision: strings(locale).decisions[decision],
                at: at.toISOString()
            }))
        },
        status,
        // Links that decide on the card that asks; the next steps on the card of a run that ended while the
        // release is ready.
        buttons: waiting
            ? decisionButtons({
                  page: runPage,
                  locale,
                  actionId: actionValue.id,
                  environmentId: environmentValue?.id ?? null,
                  // As the server judges it, of the last approval, which the sample's card waits for.
                  votes:
                      !action ||
                      (availability(action, 'releaseStatuses') ?? ['ready']).includes(release.status)
                          ? 'both'
                          : 'reject'
              })
            : finished && release.status === 'ready'
              ? offered
              : { auto: [] },
        urls: {
            ...urls,
            // The card that asks is the run's own; the others are the release's.
            openInGrant: waiting ? runPage : releasePage,
            release: releasePage,
            ...(externalUrl && { runLog: externalUrl })
        }
    }
}

/** The `release` namespace (07 §4.1), every path there, as `core` fills it from a release row. */
function releaseNamespace(release: ReleaseFacts, { document, type }: Pick<Sampled, 'document' | 'type'>) {
    const { commitSha: sha, ref } = release
    // Every environment of the document, as the server has every one of the configuration.
    const deployments = Object.fromEntries(
        itemsAt(document, 'environments').map((each) => {
            const id = textOf(each.id)
            const { status, runNumber, finishedAt } = release.deployments?.[id] ?? {}

            return [
                id,
                {
                    status: status ?? null,
                    runNumber: runNumber ?? null,
                    finishedAt: finishedAt ? new Date(finishedAt) : null
                }
            ]
        })
    )
    // A tag names no branch, and nor does the tag's own name.
    const branch =
        !ref || ref === release.tag || ref.startsWith('refs/tags/') ? null : ref.replace(/^refs\/heads\//, '')

    return {
        id: release.id,
        tag: release.tag,
        type: release.releaseTypeId,
        typeName: textOf(type?.name) || release.releaseTypeId,
        status: release.status,
        revision: release.revision,
        source: release.source,
        url: release.url,
        buildUrl: release.buildUrl,
        createdAt: release.createdAt,
        version: {
            raw: release.version.raw,
            scheme: release.version.scheme,
            major: release.version.major ?? null,
            minor: release.version.minor ?? null,
            patch: release.version.patch ?? null,
            prerelease: null,
            build: null
        },
        commit: { sha, shortSha: sha ? sha.slice(0, 9) : null, message: null, branch },
        fields: release.fields,
        changes: release.changes.slice(0, MAX_FACT_CHANGES).map((change) => ({
            sha: change.sha,
            shortSha: change.sha.slice(0, 9),
            message: change.message,
            author: change.authorName,
            pr: change.prNumber,
            issues: change.issueKeys
        })),
        changesTruncated: release.changesCount > MAX_FACT_CHANGES,
        changedPaths: [],
        authors: release.authors,
        pullRequests: [],
        deployments,
        succeededEnvironments: Object.entries(deployments).flatMap(([id, { status }]) =>
            status === 'succeeded' ? [id] : []
        )
    }
}

/**
 * The template the card is drawn from, or undefined where what is written cannot be drawn: publishing
 * refuses it, so no message is ever made of it.
 */
export function sampleTemplate({
    event,
    card,
    channel
}: Pick<Sampled, 'event' | 'card' | 'channel'>): CardTemplate | undefined {
    const locale = sampleLocale(channel)
    const template = card
        ? { ...defaultCards(locale)[event], blocks: card.blocks as BlockTemplate[] }
        : defaultCards(locale)[event]
    // Of the shape of a block, not of what it names, which draws all the same.
    const unshaped = validateCardTemplate(
        { event, blocks: template.blocks },
        { actions: [], environments: [] }
    ).some((issue) => ['CARD-100', 'CARD-101', 'CARD-103'].includes(issue.code))

    if (unshaped || !template.blocks.every(isObject)) return undefined
    // As on the server: the line a card had on how to approve is left off the card of a run, whose buttons
    // stand for it.
    if (!event.startsWith('run.')) return template

    return { ...template, blocks: template.blocks.filter((block) => !isHowToApprove(block)) }
}

/** The card as the server would make it of the sample, before a platform draws it. */
export function sampleCard(sampled: Sampled) {
    const template = isPosted(sampled.event) ? sampleTemplate(sampled) : undefined

    if (!template) return undefined

    try {
        return renderCard(template, sampleInput(sampled))
    } catch {
        // Something written as no card takes it, which the check of its shape did not see.
        return undefined
    }
}
