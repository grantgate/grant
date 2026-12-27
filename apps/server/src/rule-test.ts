// SPDX-License-Identifier: Apache-2.0
// The rule tester: what each rule of a draft says of the latest releases of a project, and of one typed by
// hand, in each environment, and what each release would then recommend. It judges with what release pages
// and cards judge with (releasePlaces, releaseRecommendations), so it cannot say otherwise. Nothing is written.

import { type ProjectConfig, parseConfig } from '@grantgate/config-model'
import {
    checkRules,
    matchingPatternsIssue,
    newWorkBudget,
    type ReleaseRecord,
    redactSecrets,
    releasePlaces,
    ruleApplies
} from '@grantgate/core'
import type { GuardedCallbackResultStore, ProjectRow, ReleaseStore } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type ConfigToolPorts, configInvalid, configurableProject, triedConfig } from './config-tools.ts'
import { NO_ID, sampleRelease } from './dry-run-sample.ts'
import { problem } from './problem.ts'
import { CONFIG_BODY_LIMIT } from './project-config.ts'
import { rateLimit } from './rate-limit.ts'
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
        Pick<GuardedCallbackResultStore, 'databaseTime'>
}

type Asked = z.infer<typeof api.testRulesBody>

/** The types the rules apply to, all of them where a rule applies to every type or there is no rule. */
function fitting({ rules, releaseTypes }: ProjectConfig) {
    const named = new Set(rules.flatMap(({ appliesTo }) => appliesTo.releaseTypes))
    const every = rules.length === 0 || rules.some(({ appliesTo }) => appliesTo.releaseTypes.length === 0)

    return releaseTypes.map(({ id }) => id).filter((id) => every || named.has(id))
}

/** What the rules say of one release, in every place its pages and cards judge. */
function judgeRules(
    release: ReleaseRecord,
    config: ProjectConfig,
    project: ProjectRow,
    { now, calendarNow }: { now: Date; calendarNow: Date }
) {
    // What a release page has for one release, so that what is said here is what it says.
    const work = newWorkBudget()
    const had = work.left
    const places = releasePlaces({ release, config, project, now, calendarNow, work })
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
            const key = JSON.stringify([result, reason, code])
            const group = alike.get(key) ?? { result, environments: [], reason, code, failed }
            group.environments.push(environment?.id ?? null)
            alike.set(key, group)
        }

        return { ruleId: rule.id, judged: [...alike.values()] }
    })
    const said = project.archived ? [] : releaseRecommendations({ release, config, project, now, places })
    const recommended = said.map(({ environmentId, actionId, reason }) => ({
        environment: environmentId,
        actionId,
        reason: reason && redactSecrets(reason)
    }))
    const read = new Set(places.map(({ environment }) => environment?.id))
    const unreadable = config.environments.flatMap(({ id }) => (read.has(id) ? [] : [id]))

    return { tested: { rules, recommended, unreadable }, took: had - work.left }
}

export function ruleTestRoutes(ports: RuleTestOptions): Hono {
    const app = new Hono()
    const { store, clock } = ports
    const configurable = (c: Context) => configurableProject(c, ports, 'test its rules')
    const rate = rateLimit({ max: PER_MINUTE, windowMs: 60_000, clock })
    // Conditions run on this process's one thread: a second test beside one would take as much of it again.
    let testing = false
    const later = (c: Context, detail: string, seconds: number) =>
        problem(
            c,
            { status: 429, code: 'rate_limited', title: 'Too many rule tests', detail },
            { 'retry-after': String(seconds) }
        )

    async function answer(
        c: Context,
        { project, userId }: { project: ProjectRow; userId: string },
        { releaseTypes, sample }: Asked,
        config: ProjectConfig,
        revisionId: string | null
    ) {
        const releases: ReleaseRecord[] = []
        const warnings = project.archived ? [ARCHIVED] : []
        const known = config.releaseTypes.map(({ id }) => id)
        const unknown = (releaseTypes ?? []).flatMap((id, index) =>
            known.includes(id)
                ? []
                : [{ pointer: `/releaseTypes/${index}`, code: 'unknown', message: `No release type ${id}` }]
        )

        if (unknown.length > 0) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'The test is not valid',
                detail: `The configuration has no release type ${unknown.map((each) => each.message.slice('No release type '.length)).join(', ')}. Name release types by id: ${known.join(', ')}.`,
                errors: unknown
            })
        }

        if (sample) {
            // A publish judges these: without one, matching would compile them however many they are.
            const tooLarge = await matchingPatternsIssue(config, pause)
            if (tooLarge) {
                return configInvalid(
                    c,
                    'The patterns that match a tag are over what a configuration may have, so the sample was not made. Correct this first, or leave the sample out.',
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
                const { code, message, hint } = made.error
                const detail = hint ? `${message} ${hint}` : message
                return problem(c, { status: 422, code, title: 'The sample is not a release', detail })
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

        for (const release of releases) {
            const { id, tag, releaseTypeId: type, status } = release
            const of = { id: id === NO_ID ? null : id, tag, type, status }

            if (total.left <= 0) {
                tested.push({ ...of, rules: null, recommended: [], unreadable: [] })
                continue
            }
            await pause()
            const judged = judgeRules(release, config, project, at)
            total.left -= judged.took
            tested.push({ ...of, ...judged.tested })
        }

        return c.json({
            revisionId,
            releases: tested,
            rules,
            warnings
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
                    title: 'Body too large',
                    detail: `A rule test can be at most ${CONFIG_BODY_LIMIT / 1024} KB.`
                })
        }),
        async (c) => {
            c.header('cache-control', 'no-store')
            const before = await configurable(c)
            if (!before.ok) return before.response

            if (!rate.take(before.userId)) {
                return later(
                    c,
                    `You can send up to ${PER_MINUTE} rule tests per minute. Wait a minute, then send this one again.`,
                    60
                )
            }
            const body = await readBody(c, api.testRulesBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'The test is not valid',
                    detail: 'Send {} to try the open draft, or {"document": {…}} to try one as it is written.',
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
                        'The document cannot be read as a configuration, so no rule was tried. Fix these errors first.',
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
                return later(c, 'Another rule test is running. Send this one again in a few seconds.', 5)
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
