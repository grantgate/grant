// SPDX-License-Identifier: Apache-2.0
// A release's card (.plan/08 §6–§7, 03 §10–§12): which event it shows, which channels it goes to, which
// template it uses and what it is rendered with. Pure: the job that posts it reads and writes through ports.

import { type BlockTemplate, type CardInput, type CardTemplate, defaultCards } from '@grantgate/card-model'
import type { CardEvent, Channel, ProjectConfig, ReleaseType } from '@grantgate/config-model'
import {
    ExpressionError,
    evaluateCondition,
    MAX_FACT_CHANGES,
    mentionedNames,
    nullRulesOutTrue,
    type WorkBudget
} from '@grantgate/expression'
import { said, type Words } from '@grantgate/words'
import { type TooLarge, tooLargeToRead } from './action-rules.ts'
import { cardLink, cardText, cardValue } from './card-values.ts'
import { classOf } from './class-of.ts'
import { type DeploymentRun, deploymentsOf, succeededEnvironments } from './deployments.ts'
import type { ReleaseRecord } from './ports.ts'
import type { KeptChange } from './release-changes.ts'
import { branchOf, releaseCardEvent } from './release-status.ts'
import type { FieldValue } from './release-type.ts'
import { versionNamespace } from './release-version.ts'
import { newWorkBudget } from './work-budget.ts'

export { releaseCardEvent }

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

/** What Grant does not record of a release yet, which every release holds as null (07 D-07.16). */
const UNRECORDED = { commit: { message: null } }

const changeFact = ({ sha, message, authorName, prNumber, issueKeys }: KeptChange) => ({
    sha,
    shortSha: sha.slice(0, 9),
    message,
    author: authorName,
    pr: prNumber,
    issues: issueKeys
})

/** A change as a card's list takes it (08 §6.3). */
export const listedChange = ({
    sha,
    shortSha,
    message,
    author,
    pr,
    issues
}: ReturnType<typeof changeFact>) => ({
    sha,
    shortSha,
    message,
    ...(author !== null && { author }),
    ...(pr !== null && { pr }),
    ...(issues.length > 0 && { issues })
})

/** A release as an event carries it: without its change list (07 §4.8). */
export const inEvent = <Release extends { changes: unknown[]; changesTruncated: boolean }>(
    release: Release
) => ({
    ...release,
    changes: [] as Release['changes'],
    changesTruncated: false
})

/** What every release event holds as null, whatever its release: a publish judges a route by it. */
export const RELEASE_EVENT_NULLS = {
    environment: null,
    action: null,
    run: null,
    actor: null,
    release: UNRECORDED
}

/**
 * The `release` namespace (07 §4.1). Every documented path is there (D-07.2): what the release row does not
 * hold yet (enrichment) is null or empty, so a condition such as `release.commit.message == null` evaluates
 * instead of failing. `deploymentRuns` are the runs of the release that the store gave as counting
 * (`listDeploymentRuns`): what was deployed where is told from them by `config`.
 */
export function releaseNamespace(
    release: ReleaseRecord,
    config: ProjectConfig,
    deploymentRuns: readonly DeploymentRun[]
) {
    const type = config.releaseTypes.find((item) => item.id === release.releaseTypeId)
    const sha = release.commitSha
    const deployments = deploymentsOf(config, release, deploymentRuns)

    return {
        id: release.id,
        tag: release.tag,
        type: release.releaseTypeId,
        typeName: type?.name ?? release.releaseTypeId,
        status: release.status,
        revision: release.revision,
        source: release.source,
        url: release.url,
        buildUrl: release.buildUrl,
        createdAt: release.createdAt,
        version: versionNamespace(release.version),
        commit: {
            sha,
            shortSha: sha ? sha.slice(0, 9) : null,
            message: UNRECORDED.commit.message,
            branch: branchOf(release.ref, release.tag)
        },
        fields: release.fields,
        changes: release.changes.slice(0, MAX_FACT_CHANGES).map(changeFact),
        changesTruncated: release.changesCount > MAX_FACT_CHANGES,
        changedPaths: [],
        authors: release.authors,
        pullRequests: [],
        deployments,
        succeededEnvironments: succeededEnvironments(deployments)
    }
}

const shown = <Value>(value: Value) => cardValue(value as FieldValue) as Value

/** The `release` namespace as a card may show it: what was announced, without credentials. */
export function cardReleaseNamespace(
    release: ReleaseRecord,
    config: ProjectConfig,
    deploymentRuns: readonly DeploymentRun[]
) {
    const value = releaseNamespace(release, config, deploymentRuns)

    return {
        ...value,
        tag: cardText(value.tag),
        version: shown(value.version),
        commit: shown(value.commit),
        url: cardLink(value.url),
        buildUrl: cardLink(value.buildUrl),
        changes: shown(value.changes),
        fields: shown(value.fields),
        authors: shown(value.authors)
    }
}

/** An author as a card's list takes it (08 §6.3). */
export const listedAuthor = ({ name, commits }: { name: string; commits: number }) => ({ name, commits })

/** The custom fields a card lists (08 §4.5), from values a card may already carry. */
export function shownFields(type: ReleaseType | undefined, values: Record<string, FieldValue>) {
    return (type?.fields ?? [])
        .filter((field) => field.showOnCard && Object.hasOwn(values, field.key))
        .map((field) => {
            const value = values[field.key]

            return {
                label: field.label,
                value: typeof value === 'string' ? value : JSON.stringify(value),
                ...((field.type === 'image_ref' || field.type === 'json') && { mono: true })
            }
        })
}

/**
 * The `event` namespace of a release event (07 §4.8), which routes are judged by: the release as it was
 * announced, and null for what a release event does not have.
 */
export function releaseEventNamespace(
    release: ReleaseRecord,
    config: ProjectConfig,
    event: CardEvent,
    deploymentRuns: readonly DeploymentRun[]
) {
    return {
        type: event,
        status: release.status,
        release: inEvent(releaseNamespace(release, config, deploymentRuns)),
        environment: null,
        action: null,
        run: null,
        actor: null
    }
}

export interface RoutedChannels {
    channels: Channel[]
    /** Routes whose condition could not be evaluated: left out, and said why (fail closed, 07 §8). */
    failed: Array<{
        routeId: string
        /** Of an ExpressionError. */
        code?: string
        /** Of anything else thrown: its class. */
        errorName?: string
        /** Refused for what all the conditions take together, and not for anything in itself. */
        together?: true
        /** What is to be said where it is the release that is at fault, and not the route. */
        tooLarge?: TooLarge
        message: string
        /** Of `message`, where it is the engine's sentence as it is. */
        words?: Words | undefined
    }>
}

type NamePath = ReadonlyArray<string | number>

/**
 * Whether what stands at a name of an event, such as `['event', 'release', 'url']`, is not known, or anything
 * under it. A route whose answer may depend on one does not match, and is no failure.
 */
export type UnknownNames = (path: NamePath) => boolean

/** By its prototype: a map may hold a `constructor` of its own, as the id of an environment. */
const isMap = (value: unknown): value is object =>
    typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype

/** Whether a map stands at `path`, reached through maps only: that much is always known. */
function isThere(scope: unknown, path: NamePath) {
    let value = scope

    for (const key of path) {
        if (!isMap(value) || !Object.hasOwn(value, key)) return false
        value = (value as Record<string, unknown>)[key]
    }

    return isMap(value)
}

/**
 * The names not known that `when` mentions, on whichever side of it: one too many costs nothing, as CEL
 * settles a side that does not matter. A map taken as a value is one of them when anything under it is not
 * known, and is then left out whole: whatever else reads under it fails too, so such a route may be passed
 * over though its answer was there.
 */
function unknownIn(when: string, unknown: UnknownNames, activation: Record<string, unknown>): NamePath[] {
    return mentionedNames(when, 'routing.when')
        .filter(({ path, asked }) => !(asked && isThere(activation, path)) && unknown(path))
        .map(({ path }) => path)
}

/** What a name that is not known fails with. No failure of the engine's own reads so. */
const NOT_KNOWN = 'The value of this name is not known'

/** `map`, failing where one of `paths` begins with a name that it does not have. */
function failing(map: Record<string, unknown>, paths: readonly NamePath[]) {
    // What was not there to begin with fails too, rather than answer `has()` with a false.
    const gone = new Set(paths.map(([key]) => String(key)).filter((key) => !Object.hasOwn(map, key)))
    const refuse = (key: string | symbol) => {
        if (typeof key === 'string' && gone.has(key)) throw new ExpressionError('EXP-200', NOT_KNOWN)
    }

    return new Proxy(map, {
        get: (target, key, receiver) => (refuse(key), Reflect.get(target, key, receiver)),
        has: (target, key) => (refuse(key), Reflect.has(target, key)),
        getOwnPropertyDescriptor: (target, key) => (
            refuse(key), Reflect.getOwnPropertyDescriptor(target, key)
        )
    })
}

/** `scope` without each of `paths`. Reading one under a name it keeps, or asking whether it is there, fails. */
function without(scope: object, paths: readonly NamePath[]): Record<string, unknown> {
    const under = new Map<string, NamePath[]>()

    for (const [key, ...rest] of paths) under.set(String(key), [...(under.get(String(key)) ?? []), rest])

    return Object.fromEntries(
        Object.entries(scope).flatMap(([key, value]): [string, unknown][] => {
            const rest = under.get(key)

            if (!rest) return [[key, value]]
            // Only a map can lose a part of itself: anything else goes whole.
            const map = rest.every((path) => path.length > 0) && isMap(value)

            return map ? [[key, failing(without(value, rest), rest)]] : []
        })
    )
}

/**
 * Whether `when` is true whatever the names at `paths` hold: they are made to fail, and CEL takes a true `||`
 * over a failed side, and a false `&&`. No value is ever guessed for one. A failure that is not theirs is
 * thrown on, to fail the route as any other would; where both sides fail, CEL keeps one of the two.
 */
function isTrueWithout(
    when: string,
    activation: Record<string, unknown>,
    paths: readonly NamePath[],
    work: WorkBudget
) {
    const scope = without(activation, paths)

    try {
        return evaluateCondition(when, scope, 'routing.when', work)
    } catch (error) {
        const message = asExpressionError(error)?.message

        // `event` taken whole is left out altogether, and the engine then says it has no such name.
        if (message === NOT_KNOWN || (!('event' in scope) && message === 'Unknown variable: event'))
            return false
        throw error
    }
}

/**
 * The channels an event goes to (03 §11): every matching route in order, until one says `stop`; when none
 * matches, the project's default channel; with neither, no channel (the event shows on the web only).
 *
 * A route that cannot be evaluated fails closed (07 §8): it sends nowhere, a failed `stop` route still stops
 * the routes after it (they were written to come after it only when it does not match), and with any route
 * failed there is no fallback to the default channel. One failure is none: of a route that could not have
 * matched anyway, the values that are null being what they are (`nullRulesOutTrue`), as
 * `event.environment.id == "production"` of a release event, which has no environment. It is about other
 * events, and only does not match.
 */
export function routeEvent(
    config: ProjectConfig,
    activation: Record<string, unknown>,
    unknown?: UnknownNames,
    work: WorkBudget = newWorkBudget()
): RoutedChannels {
    const ids: string[] = []
    const failed: RoutedChannels['failed'] = []
    let matched = false

    for (const route of config.routing) {
        let matches = false

        try {
            const hidden = unknown ? unknownIn(route.when, unknown, activation) : []

            matches =
                hidden.length > 0
                    ? isTrueWithout(route.when, activation, hidden, work)
                    : evaluateCondition(route.when, activation, 'routing.when', work)
        } catch (error) {
            const refusal = asExpressionError(error)

            // Only the engine's failure is passed over: whatever else is thrown fails the route.
            if (refusal && nullRulesOutTrue(route.when, 'routing.when', activation)) {
                continue
            }

            failed.push({
                routeId: route.id,
                ...(refusal
                    ? {
                          code: refusal.code,
                          ...(refusal.together && { together: true as const }),
                          ...(refusal.oversized !== undefined && {
                              tooLarge: tooLargeToRead(refusal.oversized)
                          }),
                          // The engine can quote the values the condition read.
                          ...engineSaid(refusal)
                      }
                    : // Not the engine's words: whatever it is, only its class is kept.
                      {
                          errorName: classOf(error),
                          ...said('route.unexpected_error', {
                              message: 'The route condition met an unexpected error.'
                          })
                      })
            })

            if (route.stop) {
                break
            }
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

    if (!matched && failed.length === 0 && config.project.defaultChannel) {
        ids.push(config.project.defaultChannel)
    }

    return {
        channels: ids.flatMap((id) => config.channels.filter((channel) => channel.id === id)),
        failed
    }
}

/** The engine's message as it may be shown: what names it goes with it only where nothing was taken out. */
function engineSaid({ message, words }: ExpressionError) {
    const text = cardText(message)

    return { message: text, ...(words && text === message && { words }) }
}

/** The engine's own error, or undefined. `instanceof` asks for the prototype, which a value can refuse. */
function asExpressionError(error: unknown): ExpressionError | undefined {
    try {
        return error instanceof ExpressionError ? error : undefined
    } catch {
        return undefined
    }
}

/** The parts an event may lack (07 §4.8): a release event holds each as null. */
export const EVENT_PARTS: readonly string[] = ['environment', 'action', 'run', 'actor']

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

/** One entry of a card's `recommendations` (08 §6.2). `name` is what `join` reads. */
export interface CardRecommendation {
    name: string
    actionId: string
    actionLabel: string
    environmentId: string | null
    environmentName: string | null
    reason: string | null
}

/**
 * A page of Grant as a card or a chat reply links to it. The address names the organization the page is in:
 * who opens it may be working in another of theirs, where the same slug and number are another project's.
 */
export const grantPage = ({ baseUrl, orgId }: { baseUrl: string; orgId: string }, path: string) =>
    `${baseUrl.replace(/\/+$/, '')}${path}?org=${encodeURIComponent(orgId)}`

/** What the card of a release event is rendered with (08 §6). */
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
    /** The organization of the project. */
    orgId: string
    now: Date
    /** The release's runs that count (`listDeploymentRuns`). */
    deploymentRuns: readonly DeploymentRun[]
    /** What the project's rules recommend for the release; none unless given. */
    recommendations?: readonly CardRecommendation[]
    /** The release's buttons; none unless given. */
    buttons?: CardInput['buttons']
}): CardInput {
    const { release, config, project, event, channel, deploymentRuns } = options
    const releaseValue = cardReleaseNamespace(release, config, deploymentRuns)
    const type = config.releaseTypes.find((item) => item.id === release.releaseTypeId)
    return {
        cardKey: releaseCardKey(release.id),
        rev: options.revision,
        locale: channel.locale,
        ...((channel.timezone ?? config.project.timezone) && {
            timezone: channel.timezone ?? config.project.timezone
        }),
        context: {
            event: {
                ...releaseEventNamespace(release, config, event, deploymentRuns),
                release: inEvent(releaseValue)
            },
            project: projectNamespace(project, config),
            release: releaseValue,
            now: options.now,
            // Every namespace of the card context is there (08 §6.1): what a release event has none of is null.
            environment: null,
            action: null,
            run: null,
            actor: null,
            // A rule's reason may quote what was announced.
            recommendations: (options.recommendations ?? []).map((each) => ({
                ...each,
                reason: each.reason === null ? null : cardText(each.reason)
            })),
            approval: null,
            result: null,
            freeze: null
        },
        lists: {
            changes: releaseValue.changes.map(listedChange),
            authors: releaseValue.authors.map(listedAuthor)
        },
        // The list holds the newest only.
        totals: { changes: release.changesCount },
        releaseFields: shownFields(type, releaseValue.fields),
        status: event === 'release.failed' ? 'failed' : null,
        buttons: options.buttons ?? { auto: [] },
        urls: {
            openInGrant: grantPage(
                options,
                `/projects/${encodeURIComponent(project.slug)}/releases/${release.id}`
            ),
            ...(releaseValue.url && { releaseNotes: releaseValue.url }),
            ...(releaseValue.buildUrl && { buildLog: releaseValue.buildUrl })
        }
    }
}
