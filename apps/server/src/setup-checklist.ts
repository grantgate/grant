// SPDX-License-Identifier: Apache-2.0
// What a project still needs before its buttons work, computed each time from what is stored: the draft, or
// else what is published, the connections, the members and the releases. Nothing is ticked by hand and
// nothing is written. No step is done that publishing would refuse as it is written.

import {
    type Action,
    type ConfigIssue,
    connectionRefusal,
    EXECUTOR_CAPABILITIES,
    GRANT_CONTEXT,
    type ProjectConfig,
    parseConfig,
    takesSent
} from '@grantgate/config-model'
import { ConnectorError, type Logger, type LookupResult } from '@grantgate/connector-sdk'
import { type Clock, checkConfig, isUnbound, memberShortfalls, sourcedSettings } from '@grantgate/core'
import type {
    ConnectionRow,
    ConnectionStore,
    ProjectRoleStore,
    ReleaseStore,
    RevisionRow
} from '@grantgate/db'
import { said } from '@grantgate/words'
import { Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { configMembers } from './config-members.ts'
import { type ConfigToolPorts, configurableProject } from './config-tools.ts'
import { type ConnectionLists, KEPT_MS } from './connection-lookups.ts'
import { CONNECTORS, EXECUTOR_CHECKS, orgConnectionIn } from './connectors.ts'
import { errorFields } from './error-text.ts'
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
/** How long the workflow files are waited for together. What comes later is kept for the next time. */
const WORKFLOW_WAIT_MS = 5_000
/** Of a connection's reads a minute, what is left to the lists a person chooses from. */
export const READS_LEFT_FOR_LOOKUPS = 4
const WORKFLOW = 'github.workflow_dispatch'
/** What says that a workflow is not set up; anything else says only that Grant cannot tell. */
const NOT_SET_UP = new Set([
    'not_configured',
    'not_found',
    'not_startable',
    'missing_inputs',
    'unsent_inputs'
])

export interface SetupChecklistOptions extends ConfigToolPorts {
    store: ConfigToolPorts['store'] &
        Pick<ConnectionStore, 'listConnections'> &
        Pick<ReleaseStore, 'listReleases'>
    roles: ConfigToolPorts['roles'] & Pick<ProjectRoleStore, 'listApprovalCandidates'>
    /** A person's checks of a configuration, shared with validating and publishing one. */
    checks: RateLimit
    /** What connections offer, shared with the lookup route; without it no workflow file is read. */
    lists?: ConnectionLists
    waitMs?: number
    log?: Pick<Logger, 'warn'>
}

type Configured = Pick<
    ProjectConfig,
    'sources' | 'environments' | 'releaseTypes' | 'actions' | 'channels' | 'variables'
>
type Connections = ReadonlyMap<string, ConnectionRow>
type Read = 'draft' | 'published'
type Section = 'sources' | 'environments' | 'releaseTypes' | 'actions' | 'channels'
type Workflow = Extract<api.SetupItem, { key: 'workflow' }>
type Problem = Omit<NonNullable<Workflow['facts']>['problems'][number], 'action'>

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

    return (
        revision: RevisionRow,
        published: RevisionRow | undefined,
        rows: readonly ConnectionRow[],
        take: () => boolean
    ) => {
        const uses = rows
            .map(({ id, kind, status, name, projectIds, protectedOnly }) =>
                JSON.stringify([id, kind, status, name, projectIds, protectedOnly])
            )
            .sort()
        const key = JSON.stringify([revision.id, revision.draftVersion, published?.id, uses])
        const now = clock.now().getTime()
        const known = kept.get(key)

        if (known && known.until > now) return known.errors
        if (!take()) return undefined

        const connections = new Map(rows.map((row) => [row.id, orgConnectionIn(row, CONNECTORS)]))
        const project = { id: revision.projectId, published: published?.document }
        const checked = checkConfig(revision.document, { ...CHECK_CONTEXT, connections, project })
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

/** Whether the project may not use it at all: the environments are publishing's to judge. */
const notAllowed = (connection: ConnectionRow, projectId: string) =>
    connectionRefusal(connection, projectId, 'not_judged') !== undefined

/**
 * How the connection a thing names is; `missing` where the organization has none of that id, and
 * `not_allowed` where this project may not use it, whatever its status.
 */
function held(id: string, connection: string | undefined, connections: Connections, projectId: string) {
    const found = connections.get(connection ?? '')
    const status = found && notAllowed(found, projectId) ? ('not_allowed' as const) : found?.status

    return { id, connection: found?.name ?? null, status: status ?? ('missing' as const) }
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
function configured(
    config: Configured,
    connections: Connections,
    errors: readonly Refusal[] | undefined,
    projectId: string
) {
    const refused = (section: Section) => refusedIn(errors, section, config[section])

    const sources = (): api.SetupItem => {
        const unhealthy = config.sources
            .map(({ id, connection }) => held(id, connection, connections, projectId))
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
            .map(({ id, executor }) => held(id, executor.connection, connections, projectId))
            .filter(({ status }) => status !== 'ok')
        const facts = { count: config.actions.length, unhealthy, refused: refused('actions') }
        const state = stateOf(facts.count, facts.refused, unhealthy)

        return { key: 'first_action', state, skippable: false, facts }
    }

    const channels = (): api.SetupItem => {
        const unhealthy = config.channels
            .flatMap(({ id, connection }) =>
                connection ? [held(id, connection, connections, projectId)] : []
            )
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

/** Whether publishing would refuse these settings of a workflow action: no run could start by them. */
function refusedSettings(action: Action, settings: Record<string, unknown>) {
    const mode = action.result.mode ?? EXECUTOR_CAPABILITIES[WORKFLOW].modes[0]
    try {
        const check = EXECUTOR_CHECKS.get(WORKFLOW)
        const mappingKeys = Object.keys(action.mapping)
        const found = check?.({ config: settings, mappingKeys, ...(mode && { resultMode: mode }) })
        return found?.some(({ severity }) => severity === 'error') === true
    } catch {
        // As publishing answers settings it could not check.
        return true
    }
}

/** The file an action asks to be read, or what is wrong with it before anything is. */
type Asked =
    | { problem: Problem; connection?: undefined; params?: undefined }
    | { problem?: undefined; connection: ConnectionRow; params: Record<string, string> }

function workflowOf(action: Action, config: Configured, connections: Connections, projectId: string): Asked {
    // As publish reads them: what the action leaves out, the project's source gives.
    const { settings, templated } = sourcedSettings(config, WORKFLOW, action.executor.config)
    const { repo, workflow, ref } = settings
    const asked = [repo, workflow, ref]
    const found = (reason: Problem['reason']): Asked => ({ problem: { reason } })

    // A source's default branch written as a template is one no run can use (CFG-502).
    if (templated || asked.some(isUnbound) || refusedSettings(action, settings))
        return found('not_configured')
    if (asked.some((value) => typeof value === 'string' && value.includes('{{'))) return found('templated')

    const connection = connections.get(action.executor.connection ?? '')
    if (connection?.kind !== 'github' || connection.status === 'disabled') return found('no_connection')
    // Refused before the file is read, or a list kept of it is answered.
    if (notAllowed(connection, projectId)) return found('not_allowed')
    const params = {
        repo: repo as string,
        workflow: workflow as string,
        ...(ref !== undefined && { ref: ref as string })
    }

    return { connection, params }
}

/** What keeps the file read from taking what the action sends, if anything. */
function judged(action: Action, found: LookupResult): Problem | undefined {
    if (found.unusable !== undefined) return { reason: found.notStartable ? 'not_startable' : 'unreadable' }

    const declared = new Set(found.items.map(({ value }) => value))
    const sent = Object.keys(action.mapping)
    if (action.executor.config.includeGrantContext !== false) sent.push(GRANT_CONTEXT)
    const namesShort = found.incomplete && !found.itemsWhole
    const missing = sent.filter((name) => !declared.has(name))
    const left = found.items.filter(({ value }) => !sent.includes(value))
    const unsent = left.flatMap(({ value, input }) => (input?.mustSend ? [value] : []))

    if (missing.length && !namesShort) return { reason: 'missing_inputs', missing }
    if (unsent.length) return { reason: 'unsent_inputs', unsent }

    // What must be sent may be a name left out of the list, or one not understood.
    const unsure = namesShort || left.some(({ input }) => input?.mustSendUnknown)

    return unsure ? { reason: 'unreadable' } : undefined
}

/** What a failed read says. A connector's refusals are logged where the list is read. */
function failed(error: unknown): Problem {
    const code = error instanceof ConnectorError ? error.code : 'unknown'
    if (code === 'not_found' || code === 'rate_limited') return { reason: code }
    const answered = error instanceof ConnectorError && error.options.providerStatus !== undefined
    // With no answer another try may get one. Anything else was answered, or never asked.
    const silent = ['unavailable', 'timeout', 'cancelled'].includes(code) || (code === 'unknown' && !answered)

    return { reason: silent ? 'not_answered' : 'unreadable' }
}

async function workflows(
    config: Configured,
    connections: Connections,
    projectId: string,
    lists: ConnectionLists | undefined,
    { waitMs = WORKFLOW_WAIT_MS, log }: Pick<SetupChecklistOptions, 'waitMs' | 'log'>
): Promise<api.SetupItem> {
    const github = config.actions.filter(({ executor }) => executor.kind === WORKFLOW)
    const plans = github.map((action) => {
        const asked = workflowOf(action, config, connections, projectId)
        if (asked.problem) return { action, settled: asked.problem }
        if (!lists) return { action, settled: { reason: 'not_checked' } as const }
        const known = lists.known(asked.connection, 'workflow_inputs', asked.params)
        const wrong = known && judged(action, known.result)
        // What was read stands, but what it found wrong is looked at again: it may have been put right.
        if (known && (!wrong || known.age < KEPT_MS)) return { action, settled: wrong }
        const tried = lists.lastTried(asked.connection, 'workflow_inputs', asked.params)

        return { action, asked, tried, wrong }
    })
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<Problem>((resolve) => {
        timer = setTimeout(resolve, waitMs, { reason: 'not_answered' })
    })
    // Those tried longest ago are asked for first, whatever came of it: with more than may be read in a
    // minute, or some that fail every time, each still gets its turn.
    const reads = new Map<Action, Promise<Problem | undefined>>()
    for (const plan of plans.toSorted((a, b) => (a.tried ?? 0) - (b.tried ?? 0))) {
        const { action, asked, wrong } = plan
        if (!asked || !lists) continue
        /** What was found wrong before stands where nothing newer was answered. */
        const stale = (problem: Problem) =>
            problem.reason === 'rate_limited' || problem.reason === 'not_answered'
                ? (wrong ?? problem)
                : problem
        const read = lists(asked.connection, 'workflow_inputs', asked.params, READS_LEFT_FOR_LOOKUPS)
            .then((found) => {
                if (found === 'limited') return stale({ reason: 'rate_limited' })
                return found === 'unsupported' ? { reason: 'unreadable' as const } : judged(action, found)
            })
            .catch((error: unknown) => {
                if (!(error instanceof ConnectorError)) {
                    log?.warn('A workflow file could not be checked', errorFields(error))
                }
                return stale(failed(error))
            })
        reads.set(action, Promise.race([read, late.then(stale)]))
    }
    const problems = await Promise.all(
        plans.map(async ({ action, settled }) => {
            const found = reads.has(action) ? await reads.get(action) : settled

            return found ? [{ action: action.id, ...found }] : []
        })
    ).then((each) => each.flat())
    clearTimeout(timer)
    // With no action there is nothing to set up yet; with none that is GitHub's, nothing to do.
    const wrong = !config.actions.length || problems.some(({ reason }) => NOT_SET_UP.has(reason))
    const state = wrong ? 'not_done' : problems.length ? 'not_known' : 'done'

    return { key: 'workflow', state, skippable: false, facts: { count: github.length, problems } }
}

export function setupChecklistRoutes(ports: SetupChecklistOptions): Hono {
    const app = new Hono()
    const { store, roles, clock } = ports
    const rate = rateLimit({ max: CHECKLIST_PER_MINUTE, windowMs: 60_000, clock })
    const publishCheck = keptChecks(clock)

    app.get('/:project/setup-checklist', describe(api.setupChecklist))
    app.get('/:project/setup-checklist', async (c) => {
        c.header('cache-control', 'no-store')
        const allowed = await configurableProject(c, ports, 'see what its setup still needs', 'setup')
        if (!allowed.ok) return allowed.response
        if (!rate.take(allowed.userId)) {
            const detail = `The checklist is read at most ${CHECKLIST_PER_MINUTE} times a minute for one person. Wait a minute, then load it again.`
            return problem(
                c,
                {
                    status: 429,
                    code: 'rate_limited',
                    ...said('rate_limited.checklist', {
                        params: { max: CHECKLIST_PER_MINUTE },
                        title: 'Asked too often',
                        detail
                    })
                },
                { 'retry-after': '60' }
            )
        }

        const check = c.req.query('check')
        if (check !== undefined && check !== 'workflow') {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Invalid request',
                detail: '?check= is `workflow`, or left out.'
            })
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
        const take = () => ports.checks.take(allowed.userId)
        const errors = revision ? publishCheck(revision, published, rows, take) : []
        const unread = (key: api.SetupItem['key'], skippable = false) =>
            ({ key, state: 'not_known', skippable }) as api.SetupItem
        const steps = config && configured(config, connections, errors, project.id)
        const lists = check === 'workflow' ? ports.lists : undefined
        const workflow = config && (await workflows(config, connections, project.id, lists, ports))
        const items: api.SetupItem[] = [
            ...(config && steps && workflow
                ? [
                      steps.sources(),
                      steps.environments(),
                      steps.releaseTypes(),
                      steps.actions(),
                      workflow,
                      steps.channels(),
                      access(config, configMembers(candidates))
                  ]
                : [
                      unread('source', true),
                      unread('environments'),
                      unread('release_types'),
                      unread('first_action'),
                      unread('workflow'),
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
