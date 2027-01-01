// SPDX-License-Identifier: Apache-2.0
// The rule tester: what each rule of a draft says of the latest releases of a project, and of one typed by
// hand, in each environment, and what each release would then recommend. It judges with what release pages
// judge with (releasePlaces, releaseRecommendations) and says what they show; a card may still name an action
// that a page left out for want of room. Nothing is written.

import { type ProjectConfig, parseConfig, ruleApplies } from '@grantgate/config-model'
import {
    checkRules,
    type DeploymentRun,
    matchingPatternsIssue,
    newWorkBudget,
    placeActions,
    type ReleasePlaces,
    type ReleaseRecord,
    redactSecrets,
    releasePlaces
} from '@grantgate/core'
import type { GuardedCallbackResultStore, ProjectRow, ReleaseStore, RunReadStore } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import {
    type ConfigToolPorts,
    configInvalid,
    configurableProject,
    INVALID,
    triedConfig
} from './config-tools.ts'
import { NO_ID, sampleRelease } from './dry-run-sample.ts'
import { problem } from './problem.ts'
import { CONFIG_BODY_LIMIT } from './project-config.ts'
import { rateLimit } from './rate-limit.ts'
import { starved } from './release-offers.ts'
import { releaseRecommendations } from './release-recommendations.ts'
import * as api from './rule-test.docs.ts'
import { pause } from './tag-test.ts'

const NO_DRAFT = 'Send the configuration to try as `document`, or open a draft first.'
const ARCHIVED =
    'The project is archived: its release pages offer and recommend nothing until it is restored, so nothing is recommended here.'
const LATEST_RELEASES = 10
/** A person's tests in a minute, to each server process. */
const PER_MINUTE = 30

export interface RuleTestOptions extends ConfigToolPorts {
    store: ConfigToolPorts['store'] &
        Pick<ReleaseStore, 'listLatestReleases'> &
        Pick<RunReadStore, 'listDeploymentRuns'> &
        Pick<GuardedCallbackResultStore, 'databaseTime'>
}

type Asked = z.infer<typeof api.testRulesBody>

/** The types the rules apply to, all of them where a rule applies to every type or there is no rule. */
function fitting({ rules, releaseTypes }: ProjectConfig) {
    const named = new Set(rules.flatMap(({ appliesTo }) => appliesTo.releaseTypes))
    const every = rules.length === 0 || rules.some(({ appliesTo }) => appliesTo.releaseTypes.length === 0)

    return releaseTypes.map(({ id }) => id).filter((id) => every || named.has(id))
}

type Passed = NonNullable<api.TestedRelease['places']>[number]['passed']
type Listed = ReturnType<typeof placeActions>

/** The recommendations of matched rules that came to nothing in one place, each with what stood in its way. */
function passedOver({ rules }: ReleasePlaces[number], listed: Listed): Passed {
    const { recommendedActionId: winner, recommendedBy, silencedBy, applied } = rules
    const found = listed.find(({ action }) => action.id === winner)
    /** Why the winner has no button to run it with, if it has none. */
    const lost = (): Omit<Passed[number], 'ruleId'> | undefined => {
        if (!found) return { reason: 'not_offered', by: null }
        const { action, effects, unevaluable } = found
        // A rule that was judged and holds it back does so, whatever else found no room.
        const holds = effects.reasons.find(
            ({ together, outcomes: { disable, hide } }) =>
                !together && [...disable, ...hide].includes(action.id)
        )
        if (holds) return { reason: 'held', by: holds.ruleId }
        if (starved(found)) {
            // None where the action's own condition found no room left, which others may have spent.
            const short = effects.reasons.find(({ together }) => together)

            return { reason: 'too_much', by: short?.ruleId ?? null }
        }

        return unevaluable ? { reason: 'not_judged', by: null } : undefined
    }
    const nothing = winner === null ? undefined : lost()

    return applied.flatMap(({ ruleId, outcomes }): Passed => {
        const wanted = outcomes.recommend
        if (!wanted) return []
        // No rule has its way only where an earlier one that would have found no room to be judged.
        if (winner === null) return [{ ruleId, reason: 'too_much', by: silencedBy ?? null }]
        if (wanted !== winner) return [{ ruleId, reason: 'outranked', by: recommendedBy ?? null }]
        // It asks for what the winner asks for, and comes to what that comes to.
        return nothing ? [{ ruleId, ...nothing }] : []
    })
}

/** What the rules say of one release, in every place its pages and cards judge. */
function judgeRules(
    release: ReleaseRecord,
    config: ProjectConfig,
    project: ProjectRow,
    deploymentRuns: readonly DeploymentRun[],
    { now, calendarNow }: { now: Date; calendarNow: Date }
) {
    // What a release page has for one release, so that what is said here is what it says.
    const work = newWorkBudget()
    const had = work.left
    const places = releasePlaces({ release, config, project, now, calendarNow, work, deploymentRuns })
    const rules = config.rules.map((rule) => {
        // Environments that are told the same, together.
        const alike = new Map<string, NonNullable<api.TestedRelease['rules']>[number]['judged'][number]>()

        for (const { environment, context, rules: said } of places) {
            if (!ruleApplies(rule, context)) continue
            const applied = said.applied.find(({ ruleId }) => ruleId === rule.id)
            const result = !applied ? 'not_matched' : applied.expressionError ? 'not_judged' : 'matched'
            const reason = applied ? redactSecrets(applied.reason) : null
            const code = applied?.expressionError ?? applied?.reasonError ?? null
            const failed = applied?.expressionError ? 'when' : applied?.reasonError ? 'reason' : null
            // Of a condition that found no room: all of them together, or a value of the release, is why.
            const limit = applied?.together ? 'together' : applied?.tooLarge && 'release'
            const key = JSON.stringify([result, reason, code, limit])
            const group = alike.get(key) ?? {
                result,
                environments: [],
                reason,
                code,
                failed,
                ...(limit && { limit })
            }
            group.environments.push(environment?.id ?? null)
            alike.set(key, group)
        }

        return { ruleId: rule.id, judged: [...alike.values()] }
    })
    // Asked as a release's page asks, of every action of every place, before the recommendations.
    const pages = places.map((place) => {
        // An archived project's pages have no buttons: nothing is asked, or paid for, of its actions.
        const listed = project.archived ? [] : placeActions(config.actions, place)
        const offered = new Set(
            listed.flatMap((each) => (each.unevaluable || starved(each) ? [] : [each.action.id]))
        )

        return { environment: place.environment?.id ?? null, place, listed, offered }
    })
    // Only what has a button there: a page leaves out an action that found no room, though a card names it.
    const said = project.archived
        ? []
        : releaseRecommendations({ release, config, project, now, places, deploymentRuns }).filter(
              ({ environmentId, actionId }) =>
                  pages.some((each) => each.environment === environmentId && each.offered.has(actionId))
          )
    const judgedIn = pages.map(({ environment, place, listed, offered }) => {
        // The pages of an archived project have no buttons.
        if (project.archived) return { environment, offered: [], recommendedBy: null, passed: [] }
        const shown = said.some((each) => each.environmentId === environment)

        return {
            environment,
            offered: [...offered],
            recommendedBy: shown ? (place.rules.recommendedBy ?? null) : null,
            passed: passedOver(place, listed)
        }
    })
    const recommended = said.map(({ environmentId, actionId, reason }) => ({
        environment: environmentId,
        actionId,
        reason: reason && redactSecrets(reason)
    }))
    const read = new Set(places.map(({ environment }) => environment?.id))
    const unreadable = config.environments.flatMap(({ id }) => (read.has(id) ? [] : [id]))

    return { tested: { rules, recommended, unreadable, places: judgedIn }, took: had - work.left }
}

export function ruleTestRoutes(ports: RuleTestOptions): Hono {
    const app = new Hono()
    const { store, clock } = ports
    const configurable = (c: Context) => configurableProject(c, ports, 'test its rules', 'rules')
    const rate = rateLimit({ max: PER_MINUTE, windowMs: 60_000, clock })
    // Conditions run on this process's one thread: a second test beside one would take as much of it again.
    let testing = false
    const title = 'Too many rule tests'
    const later = (c: Context, answer: { title: string; detail: string; words: Words }, seconds: number) =>
        problem(c, { status: 429, code: 'rate_limited', ...answer }, { 'retry-after': String(seconds) })

    async function answer(
        c: Context,
        { project, userId }: { project: ProjectRow; userId: string },
        { releaseTypes, sample }: Asked,
        config: ProjectConfig,
        revisionId: string | null
    ) {
        const releases: ReleaseRecord[] = []
        const warnings: Array<{ message: string; words?: Words }> = project.archived
            ? [said('project.archived.rules_test', { message: ARCHIVED })]
            : []
        const known = config.releaseTypes.map(({ id }) => id)
        const unknown = (releaseTypes ?? []).flatMap((id, index) =>
            known.includes(id)
                ? []
                : [{ pointer: `/releaseTypes/${index}`, code: 'unknown', message: `No release type ${id}` }]
        )

        if (unknown.length > 0) {
            const absent = unknown.map((each) => each.message.slice('No release type '.length))

            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.rule_types', {
                    params: { absent, known },
                    title: 'The test is not valid',
                    detail: `The configuration has no release type ${absent.join(', ')}. Name release types by id: ${known.join(', ')}.`
                }),
                errors: unknown
            })
        }

        if (sample) {
            // A publish judges these: without one, matching would compile them however many they are.
            const tooLarge = await matchingPatternsIssue(config, pause)
            if (tooLarge) {
                return configInvalid(
                    c,
                    said('config.invalid.sample_patterns', {
                        title: INVALID,
                        detail: 'The patterns that match a tag are over what a configuration may have, so the sample was not made. Correct this first, or leave the sample out.'
                    }),
                    [tooLarge]
                )
            }
            const made = await sampleRelease(sample, {
                orgId: project.orgId,
                projectId: project.id,
                revisionId: revisionId ?? NO_ID,
                releaseTypes: config.releaseTypes,
                actor: `user:${userId}`,
                clock
            })
            if (!made.ok) {
                const { code, message, hint, words } = made.error
                const detail = hint ? `${message} ${hint}` : message
                const heading = said('release.sample_refused', { title: 'The sample is not a release' })

                return problem(c, {
                    status: 422,
                    code,
                    title: heading.title,
                    detail,
                    words: { title: [heading.words], ...words }
                })
            }
            releases.push(made.release)
            warnings.push(...made.warnings)
        }

        // A rule may name a type that is no longer there.
        const types = releaseTypes ?? fitting(config).filter((id) => known.includes(id))
        if (types.length > 0) {
            const query = { projectId: project.id, releaseTypeIds: types, limit: LATEST_RELEASES }
            releases.push(...(await store.listLatestReleases({ orgId: project.orgId }, query)))
        }

        const at = { now: clock.now(), calendarNow: await store.databaseTime() }
        // What one release may take, for all of them together: those after it has gone are left unjudged.
        const total = newWorkBudget()
        await pause()
        const written = checkRules(config)
        const rules = config.rules.map(({ id }, at) => ({
            ruleId: id,
            problems: written.filter(({ pointer }) => pointer[1] === at)
        }))
        const tested: api.TestedRelease[] = []
        // Read once for all of them. A made-up release has been nowhere.
        const deploymentRuns = await store.listDeploymentRuns(
            { orgId: project.orgId },
            project.id,
            releases.flatMap(({ id }) => (id === NO_ID ? [] : [id]))
        )

        for (const release of releases) {
            const { id, tag, releaseTypeId: type, status } = release
            const of = { id: id === NO_ID ? null : id, tag, type, status }

            if (total.left <= 0) {
                tested.push({ ...of, rules: null, recommended: [], unreadable: [] })
                continue
            }
            await pause()
            const judged = judgeRules(release, config, project, deploymentRuns, at)
            total.left -= judged.took
            tested.push({ ...of, ...judged.tested })
        }

        return c.json({
            revisionId,
            releases: tested,
            rules,
            warnings: warnings.map(({ message }) => message),
            warningWords: warnings.map(({ words }) => words ?? null)
        } satisfies z.infer<typeof api.rulesTested>)
    }

    app.post('/:project/rules/test', describe(api.testRules, api.testRulesBody))
    app.post(
        '/:project/rules/test',
        bodyLimit({
            maxSize: CONFIG_BODY_LIMIT,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    ...said('request.too_large.rule_test', {
                        params: { kb: CONFIG_BODY_LIMIT / 1024 },
                        title: 'Body too large',
                        detail: `A rule test can be at most ${CONFIG_BODY_LIMIT / 1024} KB.`
                    })
                })
        }),
        async (c) => {
            c.header('cache-control', 'no-store')
            const before = await configurable(c)
            if (!before.ok) return before.response

            if (!rate.take(before.userId)) {
                return later(
                    c,
                    said('rate_limited.rule_tests', {
                        params: { max: PER_MINUTE },
                        title,
                        detail: `You can send up to ${PER_MINUTE} rule tests per minute. Wait a minute, then send this one again.`
                    }),
                    60
                )
            }
            const body = await readBody(c, api.testRulesBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    ...said('validation.failed.rule_test', {
                        title: 'The test is not valid',
                        detail: 'Send {} to try the open draft, or {"document": {…}} to try one as it is written.'
                    }),
                    errors: body.issues
                })
            }

            // Asked again: a slow body leaves time to lose the role.
            const allowed = await configurable(c)
            if (!allowed.ok) return allowed.response
            let config: ProjectConfig
            let revisionId: string | null = null

            if (body.value.document) {
                const parsed = parseConfig(body.value.document)
                if (!parsed.config) {
                    return configInvalid(
                        c,
                        said('config.invalid.rule_document', {
                            title: INVALID,
                            detail: 'The document cannot be read as a configuration, so no rule was tried. Fix these errors first.'
                        }),
                        parsed.issues
                    )
                }
                config = parsed.config
            } else {
                const read = await triedConfig(c, store, allowed.project, 'draft', NO_DRAFT)
                if (!read.ok) return read.response
                ;({ config, revisionId } = read)
            }

            if (testing) {
                return later(
                    c,
                    said('rate_limited.rule_test_running', {
                        title,
                        detail: 'Another rule test is running. Send this one again in a few seconds.'
                    }),
                    5
                )
            }
            testing = true

            try {
                return await answer(c, allowed, body.value, config, revisionId)
            } finally {
                testing = false
            }
        }
    )

    return app
}
