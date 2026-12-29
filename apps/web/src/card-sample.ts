// SPDX-License-Identifier: Apache-2.0
// What a card is drawn from on the Cards page (.plan/08 §6): a made-up release that fits the project's release
// type, fields, environments and actions. The server builds a card's input in `core` from rows the browser does
// not have; `card-sample.test.ts` holds what is made here to what `core` makes of the same release.

import {
    type BlockTemplate,
    buttonLabels,
    type CardInput,
    type CardTemplate,
    defaultCards,
    type Locale,
    type RenderedButton,
    renderCard,
    validateCardTemplate
} from '@grantgate/card-model'
import { isDrawn, itemsAt, type ReleaseEvent } from './card-facts.ts'
import { isObject, member } from './draft-document.ts'
import { textOf } from './environment-facts.ts'

type Item = Record<string, unknown>

/** What a preview is drawn for. */
export interface Sampled {
    /** The draft, of any shape. */
    document: unknown
    project: string
    event: ReleaseEvent
    /** The project's card in force; Grant's own where there is none. */
    card: Item | undefined
    channel: Item | undefined
    type: Item | undefined
    /** Where the dashboard is, for "Open in Grant". */
    baseUrl: string
    now: Date
}

const MINUTE = 60_000
export const sampleLocale = (channel: Item | undefined): Locale => (channel?.locale === 'th' ? 'th' : 'en')

/** By `order`, and as the document has them where it says none. */
const inOrder = (items: Item[]) =>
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

const CHANGES = [
    { message: 'Fix sign-in on small screens', author: 'Alex Kim', pr: 128 },
    { message: 'Show the total before payment', author: 'Sam Lee', pr: 127 },
    { message: 'Update the Thai wording of receipts', author: 'Alex Kim', pr: 125 },
    { message: 'Cache the product list', author: 'Alex Kim', pr: null }
]

/** The release that is made up: what a release row holds. */
export function sampleRelease(type: Item | undefined, event: ReleaseEvent, now: Date) {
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

type SampleRelease = ReturnType<typeof sampleRelease>

const availability = (action: Item, name: string) => {
    const list = member(member(action, 'availability'), name)

    return Array.isArray(list) ? list : undefined
}

/** The actions that can run a ready release of the type, in the order they are shown. */
const actionsFor = (document: unknown, type: Item | undefined) =>
    inOrder(itemsAt(document, 'actions')).filter(
        (action) =>
            textOf(action.id) !== '' &&
            availability(action, 'releaseTypes')?.includes(type?.id) === true &&
            (availability(action, 'releaseStatuses')?.includes('ready') ?? true)
    )

/**
 * A button for each action in each environment it runs in, as a ready release's card offers them. Which of
 * them a real card has is for the rules, guards and freezes to say, which only the server judges.
 */
export function sampleButtons(document: unknown, type: Item | undefined): NonNullable<CardInput['buttons']> {
    const actions = actionsFor(document, type)
    const places = [...inOrder(itemsAt(document, 'environments')), undefined]
    const offered = places.flatMap((place) =>
        actions
            .filter((action) => {
                const runs = availability(action, 'environments') ?? []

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
            const runs = action && availability(action, 'environments')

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

/** What the card of an event is rendered with, made up to fit the project. */
export function sampleInput(sampled: Omit<Sampled, 'card'>): CardInput {
    const { document, event, channel, type, now } = sampled
    const locale = sampleLocale(channel)
    const release = sampleRelease(type, event, now)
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
    const changes = releaseValue.changes.map(({ sha, shortSha, message, author, pr }) => ({
        sha,
        shortSha,
        message,
        author,
        ...(pr !== null && { pr })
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
    const openInGrant = `${sampled.baseUrl.replace(/\/+$/, '')}/projects/${encodeURIComponent(sampled.project)}/releases/${release.id}`
    // A webhook cannot take a press back, so its card has no buttons (08 §10.1).
    const offered = channel?.mode === 'webhook' ? { auto: [] } : sampleButtons(document, type)

    return {
        cardKey: `release:${release.id}`,
        rev: 1,
        locale,
        ...(timezone && { timezone }),
        context: {
            event: {
                type: event,
                status: release.status,
                release: { ...releaseValue, changes: [], changesTruncated: false },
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
            approval: null,
            result: null,
            freeze: null
        },
        lists: { changes, authors: releaseValue.authors },
        totals: { changes: release.changesCount },
        releaseFields,
        status: event === 'release.failed' ? 'failed' : null,
        buttons: event === 'release.ready' ? offered : { auto: [] },
        urls: { openInGrant, releaseNotes: release.url, buildLog: release.buildUrl }
    }
}

/** The `release` namespace (07 §4.1), every path there, as `core` fills it from a release row. */
function releaseNamespace(release: SampleRelease, { document, type }: Pick<Sampled, 'document' | 'type'>) {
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
        commit: {
            sha: release.commitSha,
            shortSha: release.commitSha.slice(0, 9),
            message: null,
            branch: 'main'
        },
        fields: release.fields,
        changes: release.changes.map((change) => ({
            sha: change.sha,
            shortSha: change.sha.slice(0, 9),
            message: change.message,
            author: change.authorName,
            pr: change.prNumber,
            issues: change.issueKeys
        })),
        changesTruncated: false,
        changedPaths: [],
        authors: release.authors,
        pullRequests: [],
        deployments: Object.fromEntries(
            itemsAt(document, 'environments').map((each) => [
                textOf(each.id),
                { status: null, runNumber: null, finishedAt: null }
            ])
        ),
        succeededEnvironments: []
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

    return unshaped || !template.blocks.every(isObject) ? undefined : template
}

/** The card as the server would make it of the sample, before a platform draws it. */
export function sampleCard(sampled: Sampled) {
    const template = isDrawn(sampled.event) ? sampleTemplate(sampled) : undefined

    if (!template) return undefined

    try {
        return renderCard(template, sampleInput(sampled))
    } catch {
        // Something written as no card takes it, which the check of its shape did not see.
        return undefined
    }
}
