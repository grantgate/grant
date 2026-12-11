// SPDX-License-Identifier: Apache-2.0
// A release's card (.plan/08 §6–§7, 03 §10–§12): which event it shows, which channels it goes to, which
// template it uses and what it is rendered with. Pure: the job that posts it reads and writes through ports.

import { type BlockTemplate, type CardInput, type CardTemplate, defaultCards } from '@grantgate/card-model'
import type { CardEvent, Channel, ProjectConfig, ReleaseStatus } from '@grantgate/config-model'
import { evaluateCondition } from '@grantgate/expression'
import { branchOf } from './announce.ts'
import type { ReleaseRecord } from './ports.ts'

/**
 * The card event a release in this status shows, if any. A release still building has no card yet; what a
 * superseded or withdrawn release's card shows is not decided (08), so its card stays as it was.
 */
export function releaseCardEvent(status: ReleaseStatus): CardEvent | undefined {
    return status === 'ready' ? 'release.ready' : status === 'failed' ? 'release.failed' : undefined
}

/** The same card for every event of a release (08 D-08.3). */
export const releaseCardKey = (releaseId: string) => `release:${releaseId}`

export interface CardProject {
    id: string
    slug: string
    name: string
}

/** The `project` namespace (07 §4.2). */
export function projectNamespace(project: CardProject, config: ProjectConfig) {
    return {
        id: project.id,
        slug: project.slug,
        name: config.project.name || project.name,
        timezone: config.project.timezone ?? null,
        vars: Object.fromEntries((config.variables ?? []).map((variable) => [variable.key, variable.value]))
    }
}

/**
 * The `release` namespace (07 §4.1). Every documented path is there (D-07.2): what the release row does not
 * hold yet (enrichment, deployments) is null or empty, so a condition such as `release.buildUrl == null`
 * evaluates instead of failing.
 */
export function releaseNamespace(release: ReleaseRecord, config: ProjectConfig) {
    const type = config.releaseTypes.find((item) => item.id === release.releaseTypeId)
    const sha = release.commitSha

    return {
        id: release.id,
        tag: release.tag,
        type: release.releaseTypeId,
        typeName: type?.name ?? release.releaseTypeId,
        status: release.status,
        revision: release.revision,
        source: release.source,
        url: release.url,
        buildUrl: null,
        createdAt: release.createdAt,
        version: {
            raw: release.version.raw,
            scheme: release.version.scheme,
            major: release.version.major ?? null,
            minor: release.version.minor ?? null,
            patch: release.version.patch ?? null,
            prerelease: release.version.prerelease.join('.') || null,
            build: release.version.build.join('.') || null
        },
        commit: {
            sha,
            shortSha: sha ? sha.slice(0, 9) : null,
            message: null,
            branch: branchOf(release.ref, release.tag)
        },
        fields: release.fields,
        changes: [],
        changesTruncated: false,
        changedPaths: [],
        authors: [],
        pullRequests: [],
        deployments: {},
        succeededEnvironments: []
    }
}

/** The `event` namespace of a release event (07 §4.8): what a release event does not have is null. */
export function releaseEventNamespace(release: ReleaseRecord, config: ProjectConfig, event: CardEvent) {
    return {
        type: event,
        status: release.status,
        release: releaseNamespace(release, config),
        environment: null,
        action: null,
        run: null,
        actor: null
    }
}

export interface RoutedChannels {
    channels: Channel[]
    /** Routes whose condition could not be evaluated: left out, and said why (fail closed, 07 §8). */
    failed: Array<{ routeId: string; message: string }>
}

/**
 * The channels an event goes to (03 §11): every matching route in order, until one says `stop`; when none
 * matches, the project's default channel; with neither, no channel (the event shows on the web only).
 */
export function routeEvent(config: ProjectConfig, activation: Record<string, unknown>): RoutedChannels {
    const ids: string[] = []
    const failed: RoutedChannels['failed'] = []
    let matched = false

    for (const route of config.routing) {
        let matches = false

        try {
            matches = evaluateCondition(route.when, activation, 'routing.when')
        } catch (error) {
            failed.push({
                routeId: route.id,
                message: error instanceof Error ? error.message : String(error)
            })
        }

        if (!matches) {
            continue
        }

        matched = true

        for (const id of route.channels) {
            if (!ids.includes(id)) {
                ids.push(id)
            }
        }

        if (route.stop) {
            break
        }
    }

    if (!matched && config.project.defaultChannel) {
        ids.push(config.project.defaultChannel)
    }

    return {
        channels: ids.flatMap((id) => config.channels.filter((channel) => channel.id === id)),
        failed
    }
}

/**
 * The template for an event in a channel, most specific first (08 §7.0): event, channel and release type;
 * event and release type; event and channel; event alone; else the default template, which updates in place.
 */
export function selectCardTemplate(
    config: ProjectConfig,
    event: CardEvent,
    channel: Channel,
    releaseType: string | null
): CardTemplate {
    const entries = config.cards.filter((card) => card.event === event)
    const forType = (card: (typeof entries)[number]) =>
        releaseType !== null && card.releaseTypes.includes(releaseType)
    const chosen =
        entries.find((card) => card.channel === channel.id && forType(card)) ??
        entries.find((card) => card.channel === null && forType(card)) ??
        entries.find((card) => card.channel === channel.id && card.releaseTypes.length === 0) ??
        entries.find((card) => card.channel === null && card.releaseTypes.length === 0)

    if (!chosen) {
        return defaultCards(channel.locale)[event]
    }

    return {
        event,
        channel: chosen.channel,
        releaseTypes: chosen.releaseTypes,
        updateMode: chosen.updateMode,
        // Checked against the block schema at publish (03 D-03.33).
        blocks: chosen.blocks as BlockTemplate[]
    }
}

/** What the card of a release event is rendered with (08 §6). No buttons yet: actions come with the run engine. */
export function releaseCardInput(options: {
    release: ReleaseRecord
    config: ProjectConfig
    project: CardProject
    event: CardEvent
    channel: Channel
    /** The published revision's number, carried in buttons to tell old cards (08 §2). */
    revision: number
    /** GRANT_BASE_URL, for "Open in Grant". */
    baseUrl: string
}): CardInput {
    const { release, config, project, event, channel } = options
    const releaseValue = releaseNamespace(release, config)
    const type = config.releaseTypes.find((item) => item.id === release.releaseTypeId)
    const base = options.baseUrl.replace(/\/+$/, '')

    return {
        cardKey: releaseCardKey(release.id),
        rev: options.revision,
        locale: channel.locale,
        ...((channel.timezone ?? config.project.timezone) && {
            timezone: channel.timezone ?? config.project.timezone
        }),
        context: {
            event: releaseEventNamespace(release, config, event),
            project: projectNamespace(project, config),
            release: releaseValue,
            recommendations: []
        },
        releaseFields: (type?.fields ?? [])
            .filter((field) => field.showOnCard && Object.hasOwn(release.fields, field.key))
            .map((field) => {
                const value = release.fields[field.key]

                return {
                    label: field.label,
                    value: typeof value === 'string' ? value : JSON.stringify(value),
                    ...((field.type === 'image_ref' || field.type === 'json') && { mono: true })
                }
            }),
        status: event === 'release.failed' ? 'failed' : null,
        buttons: { auto: [] },
        urls: {
            openInGrant: `${base}/projects/${encodeURIComponent(project.slug)}/releases/${release.id}`,
            ...(release.url && { releaseNotes: release.url })
        }
    }
}
