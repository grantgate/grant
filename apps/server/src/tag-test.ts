// SPDX-License-Identifier: Apache-2.0
// The tag pattern tester (.plan/03 §7.3, 04 §8.2): which release type takes a tag, the version read from it,
// and why the others do not, by the draft or the published configuration. It asks what announcing asks
// (matchTag), so it cannot say otherwise. Nothing is written.

import { isSentKind, RELEASE_SOURCE_KINDS, type ReleaseType, unsentFields } from '@grantgate/config-model'
import {
    type AnnounceError,
    type Clock,
    matchingPatternsIssue,
    matchTagByType,
    type ReleaseVersion,
    versionCaptures
} from '@grantgate/core'
import { type Joined, said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import {
    type ConfigToolPorts,
    configInvalid,
    configurableProject,
    INVALID,
    TRIED_CONFIGS,
    triedConfig
} from './config-tools.ts'
import { problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import * as api from './tag-test.docs.ts'

/** As many tags as a source's recent ones (04 §8.2). */
const MAX_TAGS = 50

/**
 * How long one request may spend matching. Patterns run on this process's one thread, and RE2 stays linear
 * but not fast: a long counted repetition takes a good part of a second on a long tag.
 */
const TIME_BUDGET_MS = 5000

/** Room for what the schema takes: 50 tags of 1,024 characters, each up to six bytes when escaped. */
const MAX_BODY = 512 * 1024

class TooSlow extends Error {}

/** A person's tests in a minute, to each server process. */
const PER_MINUTE = 30

/** Lets other requests run. */
export const pause = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Before each run of patterns: lets other requests run, and stops the test once it has had its time. */
function pacer(clock: Clock) {
    const deadline = clock.now().getTime() + TIME_BUDGET_MS

    return async () => {
        await pause()
        if (clock.now().getTime() > deadline) throw new TooSlow()
    }
}

const testBody = z.strictObject({
    // Longer than a release may be, so that the answer can say a tag is too long.
    tags: z.array(z.string().max(1024)).min(1).max(MAX_TAGS),
    config: z.enum(TRIED_CONFIGS).default('draft'),
    source: z
        .strictObject({
            kind: z.enum(RELEASE_SOURCE_KINDS),
            source: z.string().max(100).optional(),
            workflow: z.string().max(200).optional(),
            conclusion: z.enum(['success', 'failure']).optional()
        })
        .default({ kind: 'api' })
        .describe('Where the release would come from. An announcement over the API or CLI is `api`.'),
    ref: z.string().max(1024).optional(),
    type: z.string().max(100).optional()
})

type Asked = z.infer<typeof testBody>

/**
 * The source to ask matching about, and what to say of the one asked for. No sender of `api` or `manual` says
 * how a build ended, so that is left out; and a source that nothing sends is said to create nothing.
 */
function asSent(asked: Asked['source']): {
    source: Asked['source']
    warning?: string
    warningWords?: Joined
} {
    const warned = (source: Asked['source'], notes: Array<{ message: string; words: Words }>) => ({
        source,
        ...(notes.length > 0 && {
            warning: notes.map(({ message }) => message).join(' '),
            warningWords: { message: notes.map(({ words }) => words) }
        })
    })
    const { kind } = asked

    if (!isSentKind(kind)) {
        return warned(asked, [
            said('release.tag_test.undetected', {
                params: { kind },
                message: `Grant does not detect releases from \`${kind}\` yet: no release is created from this source, whichever type takes the tag.`
            })
        ])
    }
    const { conclusion, ...source } = asked
    const sender = kind === 'api' ? 'An announcement' : 'A release made by hand'
    const fields = unsentFields(source).map((field) => `\`${field}\``)
    const unsaid = () =>
        said('release.tag_test.conclusion', {
            params: { sender: kind },
            message: `${sender} says no \`conclusion\`, so it was left out of this test.`
        })
    const unnamed = () =>
        said('release.tag_test.fields', {
            params: { sender: kind, fields },
            message: `${sender} names no ${fields.join(' or ')}: no release is created from this source. Test without ${fields.join(' and ')} to see what happens.`
        })

    return warned(source, [...(conclusion ? [unsaid()] : []), ...(fields.length > 0 ? [unnamed()] : [])])
}

const refusalOf = ({ code, message, words, hint }: AnnounceError) => ({
    code,
    message,
    ...(words && { words }),
    ...(hint && { hint })
})

const versionOf = ({ scheme, raw, major, minor, patch, prerelease, build }: ReleaseVersion) => ({
    scheme,
    raw,
    ...(major !== undefined && { major }),
    ...(minor !== undefined && { minor }),
    ...(patch !== undefined && { patch }),
    prerelease,
    build
})

async function resultOf(
    tag: string,
    releaseTypes: readonly ReleaseType[],
    { source, ref, type }: Asked,
    pace: () => Promise<void>
): Promise<z.infer<typeof api.tagResult>> {
    // Each type on its own too, so that one does not hide why another does not take the tag.
    const { taken, each } = await matchTagByType({ releaseTypes, source, tag, ref, typeId: type }, pace)
    const types: z.infer<typeof api.tagResult>['types'] = []

    for (const { id, match } of each) {
        if (!match.ok) {
            types.push({ type: id, version: null, refusal: refusalOf(match.error) })
            continue
        }
        // Reading the groups runs the version pattern again.
        await pace()
        const captures = versionCaptures(tag, match.type.version)

        types.push({
            type: id,
            version: versionOf(match.version),
            ...(captures && { captures }),
            refusal: null
        })
    }

    return {
        tag,
        type: taken.ok ? taken.type.id : null,
        version: taken.ok ? versionOf(taken.version) : null,
        refusal: taken.ok ? null : refusalOf(taken.error),
        types
    }
}

export function tagTestRoutes(ports: ConfigToolPorts): Hono {
    const app = new Hono()
    const { store, clock } = ports
    const configurable = (c: Context) => configurableProject(c, ports, 'test its configuration', 'tags')
    const rate = rateLimit({ max: PER_MINUTE, windowMs: 60_000, clock })
    // Patterns run on this process's one thread: a second test beside one would take as much of it again.
    let testing = false
    const title = 'Too many tag tests'
    const later = (c: Context, answer: { title: string; detail: string; words: Words }, seconds: number) =>
        problem(c, { status: 429, code: 'rate_limited', ...answer }, { 'retry-after': String(seconds) })

    app.post('/:project/release-types/test', describe(api.testTags, testBody))
    app.post(
        '/:project/release-types/test',
        bodyLimit({
            maxSize: MAX_BODY,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    ...said('request.too_large.tag_test', {
                        params: { tags: MAX_TAGS, kb: MAX_BODY / 1024 },
                        title: 'Body too large',
                        detail: `Send at most ${MAX_TAGS} tags, in a body of at most ${MAX_BODY / 1024} KB.`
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
                    said('rate_limited.tag_tests', {
                        params: { max: PER_MINUTE },
                        title,
                        detail: `You can send up to ${PER_MINUTE} tag tests per minute. Wait a minute, then send this one again.`
                    }),
                    60
                )
            }
            const body = await readBody(c, testBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    ...said('validation.failed.tag_test', {
                        params: { tags: MAX_TAGS },
                        title: 'The test is not valid',
                        detail: `Send {"tags": ["v1.2.3"]} with 1 to ${MAX_TAGS} tags, and "config": "published" to test what is published.`
                    }),
                    errors: body.issues
                })
            }

            // Asked again: a slow body leaves time to lose the role.
            const now = await configurable(c)
            if (!now.ok) return now.response
            const { config, tags } = body.value
            const read = await triedConfig(c, store, now.project, config)
            if (!read.ok) return read.response
            const { revisionId } = read
            const { releaseTypes } = read.config

            if (testing) {
                return later(
                    c,
                    said('rate_limited.tag_test_running', {
                        title,
                        detail: 'Another tag test is running. Send this one again in a few seconds.'
                    }),
                    5
                )
            }
            testing = true
            const results: z.infer<typeof api.tagResult>[] = []
            const { source, warning, warningWords } = asSent(body.value.source)

            try {
                // A publish judges these: a draft has had none, and matching would compile them however many
                // they are. No connection or member changes the answer, so it is not timed.
                const tooLarge =
                    config === 'draft' ? await matchingPatternsIssue(read.config, pause) : undefined

                if (tooLarge) {
                    return configInvalid(
                        c,
                        said('config.invalid.tag_patterns', {
                            title: INVALID,
                            detail: 'The patterns that match a tag are over what a configuration may have, so no tag was tested against the draft. Correct this first, or send "config": "published" to test what is published.'
                        }),
                        [tooLarge]
                    )
                }
                const pace = pacer(clock)

                for (const tag of tags) {
                    results.push(await resultOf(tag, releaseTypes, { ...body.value, source }, pace))
                }
            } catch (error) {
                if (!(error instanceof TooSlow)) throw error

                return problem(c, {
                    status: 422,
                    code: 'release.test_too_slow',
                    ...said('release.test_too_slow', {
                        params: { seconds: TIME_BUDGET_MS / 1000 },
                        title: 'The patterns are too slow',
                        detail: `Testing these tags took more than ${TIME_BUDGET_MS / 1000} seconds, so it was stopped. A tag or version pattern here is very slow to match: shorten it (long repetitions such as {0,1000} are the usual cause), or send fewer tags.`
                    })
                })
            } finally {
                testing = false
            }

            return c.json({
                config,
                revisionId,
                ...(warning && { warning, warningWords }),
                results
            } satisfies z.infer<typeof api.tested>)
        }
    )

    return app
}
