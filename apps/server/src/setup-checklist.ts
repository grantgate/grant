// SPDX-License-Identifier: Apache-2.0
// What a project still needs before its buttons work, computed each time from what is stored: the draft, or
// else what is published, the connections, the members and the releases. Nothing is ticked by hand and
// nothing is written. No step is done that publishing would refuse as it is written.

import { type ConfigIssue, type ProjectConfig, parseConfig, takesSent } from '@grantgate/config-model'
import { type Clock, checkConfig, memberShortfalls } from '@grantgate/core'
import type {
    ConnectionRow,
    ConnectionStore,
    ProjectRoleStore,
    ReleaseStore,
    RevisionRow
} from '@grantgate/db'
import { Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { configMembers } from './config-members.ts'
import { type ConfigToolPorts, configurableProject } from './config-tools.ts'
import { CONNECTORS, orgConnectionOf } from './connectors.ts'
import { problem } from './problem.ts'
import { CHECK_CONTEXT } from './project-config.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'
import * as api from './setup-checklist.docs.ts'

/** A person's reads in a minute, to each server process. */
export const CHECKLIST_PER_MINUTE = 30
/** How long what publishing's check said is kept, and of how many configurations. */
const CHECK_KEPT_MS = 5 * 60_000
const CHECKS_KEPT = 200
/** Never tested, or degraded, says only that a connection may not work: runs start through a degraded one. */
const UNSURE = new Set(['pending', 'degraded'])

export interface SetupChecklistOptions extends ConfigToolPorts {
    store: ConfigToolPorts['store'] &
        Pick<ConnectionStore, 'listConnections'> &
        Pick<ReleaseStore, 'listReleases'>
    roles: ConfigToolPorts['roles'] & Pick<ProjectRoleStore, 'listApprovalCandidates'>
    /** A person's checks of a configuration, shared with validating and publishing one. */
    checks: RateLimit
}

type Configured = Pick<
    ProjectConfig,
    'sources' | 'environments' | 'releaseTypes' | 'actions' | 'channels' | 'variables'
>
type Connections = ReadonlyMap<string, ConnectionRow>
type Read = 'draft' | 'published'
type Section = 'sources' | 'environments' | 'releaseTypes' | 'actions' | 'channels'

const NOTHING: Configured = {
    sources: [],
    environments: [],
    releaseTypes: [],
    actions: [],
    channels: [],
    variables: []
}

/** The draft where it reads as a configuration, else what is published, and which of the two do not. */
function configurationOf(revisions: ReadonlyArray<readonly [Read, RevisionRow | undefined]>) {
    const read = revisions.flatMap(([from, revision]) =>
        revision ? [{ from, revision, config: parseConfig(revision.document).config }] : []
    )
    const unreadable = read.flatMap(({ from, config }) => (config ? [] : [from]))
    const used = read.find(({ config }) => config !== undefined)

    // With nothing written, nothing is done. With something that cannot be read, nothing can be said.
    return {
        from: used?.from ?? null,
        config: (used?.config as Configured | undefined) ?? (unreadable.length ? undefined : NOTHING),
        revision: used?.revision,
        unreadable
    }
}

/** What of an error the steps are judged by. */
type Refusal = Pick<ConfigIssue, 'pointer' | 'code'>

/**
 * Publishing's check of a revision against the organization's connections, run once for all it is made of:
 * undefined where it has to run and `take` gives no check for it.
 */
function keptChecks(clock: Clock) {
    const kept = new Map<string, { errors: Refusal[]; until: number }>()

    return (revision: RevisionRow, rows: readonly ConnectionRow[], take: () => boolean) => {
        const uses = rows.map(({ id, kind, status }) => `${id} ${kind} ${status}`).sort()
        const key = JSON.stringify([revision.id, revision.draftVersion, uses])
        const now = clock.now().getTime()
        const known = kept.get(key)

        if (known && known.until > now) return known.errors
        if (!take()) return undefined

        const connections = new Map(rows.map((row) => [row.id, orgConnectionOf(row.kind, CONNECTORS)]))
        const checked = checkConfig(revision.document, { ...CHECK_CONTEXT, connections })
        const errors = checked.errors.map(({ pointer, code }) => ({ pointer, code }))
        kept.delete(key)
        while (kept.size >= CHECKS_KEPT) kept.delete(kept.keys().next().value as string)
        kept.set(key, { errors, until: now + CHECK_KEPT_MS })

        return errors
    }
}

/**
 * What publishing would refuse as written in one section: of which of its items, by the codes it says. Null
 * where its check was not run.
 */
function refusedIn(
    errors: readonly Refusal[] | undefined,
    section: Section,
    items: ReadonlyArray<{ id: string }>
): api.Refused | null {
    if (!errors) return null
    const found = new Map<string | null, Set<string>>()

    for (const { pointer, code } of errors) {
        const [at, index] = pointer
        if (at !== section) continue
        const id = typeof index === 'number' ? (items[index]?.id ?? null) : null
        found.set(id, (found.get(id) ?? new Set()).add(code))
    }

    return [...found].map(([id, codes]) => ({ id, codes: [...codes] }))
}

/** How the connection a thing names is; `missing` where the organization has none of that id. */
function held(id: string, connection: string | undefined, connections: Connections) {
    const found = connections.get(connection ?? '')

    return { id, connection: found?.name ?? null, status: found?.status ?? ('missing' as const) }
}

/**
 * Done where there is something and none of it is at fault. Not known where a connection may not work, or
 * where publishing's check was not run.
 */
function stateOf(
    count: number,
    refused: api.Refused | null,
    unhealthy: ReadonlyArray<{ status: string }> = []
) {
    if (!count || refused?.length || unhealthy.some(({ status }) => !UNSURE.has(status))) return 'not_done'

    return unhealthy.length || !refused ? ('not_known' as const) : ('done' as const)
}

/** The steps that are about what is written. */
function configured(config: Configured, connections: Connections, errors: readonly Refusal[] | undefined) {
    const refused = (section: Section) => refusedIn(errors, section, config[section])

    const sources = (): api.SetupItem => {
        const unhealthy = config.sources
            .map(({ id, connection }) => held(id, connection, connections))
            .filter(({ status }) => status !== 'ok')
        const facts = { count: config.sources.length, unhealthy, refused: refused('sources') }
        const state = stateOf(facts.count, facts.refused, unhealthy)

        return { key: 'source', state, skippable: true, facts }
    }

    const environments = (): api.SetupItem => {
        const names = config.environments.map(({ name }) => name)
        const facts = { count: names.length, names, refused: refused('environments') }
        const state = stateOf(facts.count, facts.refused)

        return { key: 'environments', state, skippable: false, facts }
    }

    const releaseTypes = (): api.SetupItem => {
        // Only what Grant is sent makes a release: an announcement, or one made by hand.
        const withoutSource = config.releaseTypes.flatMap(({ id, detection }) =>
            detection.sources.some((source) => takesSent(source, 'api') || takesSent(source, 'manual'))
                ? []
                : [id]
        )
        const names = config.releaseTypes.map(({ name }) => name)
        const facts = { count: names.length, names, withoutSource, refused: refused('releaseTypes') }
        const state = withoutSource.length ? 'not_done' : stateOf(facts.count, facts.refused)

        return { key: 'release_types', state, skippable: false, facts }
    }

    const actions = (): api.SetupItem => {
        const unhealthy = config.actions
            .filter(({ executor }) => executor.connection !== undefined)
            .map(({ id, executor }) => held(id, executor.connection, connections))
            .filter(({ status }) => status !== 'ok')
        const facts = { count: config.actions.length, unhealthy, refused: refused('actions') }
        const state = stateOf(facts.count, facts.refused, unhealthy)

        return { key: 'first_action', state, skippable: false, facts }
    }

    const channels = (): api.SetupItem => {
        const unhealthy = config.channels
            .flatMap(({ id, connection }) => (connection ? [held(id, connection, connections)] : []))
            // A chat connection that only posts to webhooks is `degraded` for what else it cannot do.
            .filter(({ status }) => status !== 'ok' && status !== 'degraded')
        const facts = { count: config.channels.length, unhealthy, refused: refused('channels') }
        const state = stateOf(facts.count, facts.refused, unhealthy)

        return { key: 'channels', state, skippable: true, facts }
    }

    return { sources, environments, releaseTypes, actions, channels }
}

/** By what publishing warns of (CFG-700, CFG-713). */
function access(config: Configured, members: ReturnType<typeof configMembers>): api.SetupItem {
    const nobodyRuns: string[] = []
    const tooFewApprovers: NonNullable<
        Extract<api.SetupItem, { key: 'access' }>['facts']
    >['tooFewApprovers'] = []

    for (const short of memberShortfalls(config, members)) {
        if (short.kind === 'nobody_runs') {
            nobodyRuns.push(short.action.id)
        } else {
            const { action, environment, required, eligible } = short
            const where = environment?.id ?? null
            tooFewApprovers.push({ action: action.id, environment: where, required, eligible })
        }
    }
    const count = config.actions.length
    const state = count && !nobodyRuns.length && !tooFewApprovers.length ? 'done' : 'not_done'

    return { key: 'access', state, skippable: false, facts: { count, nobodyRuns, tooFewApprovers } }
}

export function setupChecklistRoutes(ports: SetupChecklistOptions): Hono {
    const app = new Hono()
    const { store, roles, clock } = ports
    const rate = rateLimit({ max: CHECKLIST_PER_MINUTE, windowMs: 60_000, clock })
    const check = keptChecks(clock)

    app.get('/:project/setup-checklist', describe(api.setupChecklist))
    app.get('/:project/setup-checklist', async (c) => {
        c.header('cache-control', 'no-store')
        const allowed = await configurableProject(c, ports, 'see what its setup still needs')
        if (!allowed.ok) return allowed.response
        if (!rate.take(allowed.userId)) {
            const detail = `The checklist is read at most ${CHECKLIST_PER_MINUTE} times a minute for one person. Wait a minute, then load it again.`
            return problem(
                c,
                { status: 429, code: 'rate_limited', title: 'Asked too often', detail },
                { 'retry-after': '60' }
            )
        }

        const { project } = allowed
        const scope = { orgId: project.orgId }
        const [draft, published, rows, candidates, [latest]] = await Promise.all([
            store.getOpenRevision(project.id),
            project.publishedRevisionId ? store.getPublished(project.id) : undefined,
            store.listConnections(scope),
            roles.listApprovalCandidates(scope, project.id, clock.now()),
            store.listReleases(scope, { projectId: project.id, limit: 1 })
        ])
        const connections = new Map(rows.map((row) => [row.id, row]))
        const { from, config, revision, unreadable } = configurationOf([
            ['draft', draft],
            ['published', published]
        ])
        // As publishing judges it: connections that exist and can be used, kinds this server runs, settings.
        const errors = revision ? check(revision, rows, () => ports.checks.take(allowed.userId)) : []
        const unread = (key: api.SetupItem['key'], skippable = false) =>
            ({ key, state: 'not_known', skippable }) as api.SetupItem
        const steps = config && configured(config, connections, errors)
        const items: api.SetupItem[] = [
            ...(config && steps
                ? [
                      steps.sources(),
                      steps.environments(),
                      steps.releaseTypes(),
                      steps.actions(),
                      steps.channels(),
                      access(config, configMembers(candidates))
                  ]
                : [
                      unread('source', true),
                      unread('environments'),
                      unread('release_types'),
                      unread('first_action'),
                      unread('channels', true),
                      unread('access')
                  ]),
            {
                key: 'publish',
                // Runs are refused by a published configuration that cannot be read.
                state: project.publishedRevisionId && !unreadable.includes('published') ? 'done' : 'not_done',
                skippable: false,
                facts: {
                    revision: published?.number ?? null,
                    // Counted in what publishing would publish, or not at all.
                    errors: !revision || unreadable.includes('draft') ? null : (errors?.length ?? null)
                }
            },
            {
                key: 'first_release',
                state: latest ? 'done' : 'not_done',
                skippable: false,
                facts: { tag: latest?.tag ?? null }
            }
        ]

        return c.json({
            configuration: { from, unreadable, checked: errors !== undefined },
            items
        } satisfies z.infer<typeof api.setupChecklistAnswer>)
    })

    return app
}
