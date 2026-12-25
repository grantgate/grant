// SPDX-License-Identifier: Apache-2.0
// `deploy-result` of the older release route (.plan/15 §7.4): the repository names a project, the tag its
// release, and the report goes to the run of it that `chooseRun` can name, on the guarded path of `finish`.
// A report with no such run is kept on the release. The same report again adds nothing: for ever where its
// run URL is that of one run alone, and for a while else, as another deploy can send the very same words.
//
// The secret that lets it in is held by pipelines, not by one run, so it is believed less than a run token:
// it ends only a run whose action says its workflow reports, and on a protected environment only the run
// whose URL it names.

import { createHash } from 'node:crypto'
import { sanitizeValue } from '@grantgate/card-model'
import {
    CALLBACK_STATUSES,
    type CallbackPorts,
    type CallbackStatus,
    type Clock,
    finishRunByReport,
    hasUnsafeChars,
    type IdGenerator,
    joinReportedWords,
    keptName,
    MAX_TAG_LENGTH,
    matchReleaseType,
    type NewJob,
    noteRunByReport,
    type ReportedBy,
    RUN_CARD_JOB,
    redactSecrets,
    storedText
} from '@grantgate/core'
import type { ConfigStore, ReleaseStore, RunReadStore, RunStore } from '@grantgate/db'
import { type Answer, BUSY, notARelease, recorded, refused } from './legacy-release-answers.ts'
import { type LegacyProjectStore, legacyProjects } from './legacy-release-project.ts'
import { LEGACY_ACTOR } from './legacy-release-ready.ts'
import {
    chooseRun,
    isOpen,
    mayBeMeant,
    type RunReport,
    runsWithUrl,
    runUrlKey,
    type SentRun
} from './legacy-release-run.ts'
import { RUN_CARD_PRIORITY } from './run-cards.ts'
import { admittedTarget, readAdmittedRevision } from './run-dispatch-snapshot.ts'
import { linkUrl, MAX_LINK_URL, MAX_NOTE_LENGTH } from './runs.ts'

/** The newest sent runs of a release that are looked at: far more than a release is deployed. */
const SENT_RUNS_MAX = 50
const MAX_TITLE = 200
const MAX_REQUESTER = 200
/** Far more than any id or label of an action or environment. */
const MAX_NAME = 200
/** How long a report whose URL names no run is the same report when the same words come again. */
const REPEAT_WINDOW_MS = 15 * 60_000

/** GitHub's `job.status`, which the old payload carries. */
const STATUSES: Record<string, CallbackStatus> = {
    success: 'succeeded',
    failure: 'failed',
    cancelled: 'cancelled'
}

interface DeployLog {
    info(fields: object, message: string): void
    warn(fields: object, message: string): void
}

export interface LegacyDeployResultOptions {
    store: LegacyProjectStore &
        Pick<ConfigStore, 'getRevision'> &
        Pick<ReleaseStore, 'findRelease' | 'listReleaseEvents' | 'addExternalResult'> &
        Pick<RunStore, 'getRunAdmission' | 'listRunEvents'> &
        Pick<RunReadStore, 'listReportableRuns'>
    releases: { clock: Clock; ids: IdGenerator }
    log: DeployLog
}

const sent = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value : undefined)

/** Text from outside as it is kept: nothing unseen, no credential, cut; absent when nothing is left. */
const cleaned = (value: unknown, max: number) =>
    storedText(sanitizeValue(sent(value) ?? ''), max).trim() || undefined

/** An action or environment the report names: absent for none or '', null for what is not text. */
function nameGiven(value: unknown) {
    if (value === undefined || value === null) return undefined

    return typeof value === 'string' ? value.trim().slice(0, MAX_NAME) || undefined : null
}

/** A run URL as it is kept: what `finish` takes as a link, less one with a user name or password in it. */
function keptLink(value: unknown) {
    const given = linkUrl.safeParse(typeof value === 'string' ? value.trim() : value)
    if (!given.success) return undefined
    const { username, password } = new URL(given.data)
    const link = redactSecrets(given.data)

    // A longer one would be broken by a cut.
    return username || password || link.length > MAX_LINK_URL ? undefined : link
}

/** What was reported, as it is kept and compared. */
function read(
    body: Record<string, unknown>,
    status: CallbackStatus,
    { action, environment }: Pick<RunReport, 'action' | 'environment'>
) {
    const title = cleaned(body.result_title, MAX_TITLE)
    const note = cleaned(body.result_note, MAX_NOTE_LENGTH)
    const requestedBy = cleaned(keptName(body.requested_by, MAX_REQUESTER).text, MAX_REQUESTER)
    const runUrl = keptLink(body.run_url)
    // Of what was sent, not of what is kept, so that no two reports that differ count as one.
    const said = [status, body.requested_by, body.run_url, body.result_title, body.result_note]
    const report = createHash('sha256')
        .update(JSON.stringify([...said, body.action, body.environment]))
        .digest('hex')
        .slice(0, 32)

    return {
        kept: {
            report,
            status,
            ...(requestedBy && { requestedBy }),
            ...(runUrl && { runUrl }),
            ...(title && { title }),
            ...(note && { note })
        },
        about: { runUrl: runUrlKey(body.run_url), action, environment }
    }
}

export function legacyDeployResult({
    store,
    releases: { clock, ids },
    log,
    callbacks
}: LegacyDeployResultOptions & { callbacks: CallbackPorts }) {
    const projectOf = legacyProjects(store, clock)

    type Sent = SentRun & { releaseId: string; createdAt: Date }

    /** The sent runs of the releases, newest first in each. */
    async function sentRuns(orgId: string, projectId: string, releaseIds: string[]): Promise<Sent[]> {
        const rows = await Promise.all(
            releaseIds.map(async (releaseId) =>
                (await store.listReportableRuns({ orgId }, releaseId, SENT_RUNS_MAX)).map((row) => ({
                    ...row,
                    releaseId
                }))
            )
        )
        const runs = await Promise.all(
            rows.flat().map(async ({ id, releaseId, createdAt }) => {
                const run = await callbacks.results.getRunDetail(id)

                return run?.orgId === orgId && run.projectId === projectId
                    ? { run, releaseId, createdAt }
                    : undefined
            })
        )

        return runs.filter((run) => run !== undefined)
    }

    /**
     * What a run was admitted as, each revision read once. Nothing of a run whose admission or revision cannot
     * be trusted: it can be noted, and is never ended.
     */
    function admittedAs(orgId: string) {
        const revisions = new Map<string, ReturnType<typeof readAdmittedRevision>>()

        return async (runId: string) => {
            const admission = await store.getRunAdmission({ orgId }, runId)
            if (!admission) return undefined

            const known = revisions.get(admission.configRevisionId)
            const reading = known ?? readAdmittedRevision(store, { orgId }, admission)
            revisions.set(admission.configRevisionId, reading)
            const revision = await reading

            return revision && admittedTarget(revision.config, admission)
        }
    }

    const reportOf = ({ payload }: { payload: unknown }) => (payload as { report?: unknown } | null)?.report
    /** A report of this route, or the one with the run’s own token that ended it. */
    const isReport = (event: { actor: string; toStatus: string | null; payload: unknown }) =>
        reportOf(event) !== undefined ||
        (event.actor === 'run_token' && CALLBACK_STATUSES.some((status) => status === event.toStatus))

    const takes = (events: Array<{ payload: unknown; createdAt: Date }>, report: string, since: Date) =>
        events.filter((event) => reportOf(event) === report && event.createdAt >= since)

    /** A note changes nothing that the card scan sees, so a report brings the job that draws the card. */
    const redraw = ({ orgId, id }: { orgId: string; id: string }): NewJob => ({
        id: ids.next(),
        orgId,
        type: RUN_CARD_JOB,
        payload: { runId: id, redraw: true },
        priority: RUN_CARD_PRIORITY,
        runAt: clock.now()
    })

    /**
     * The report on its run. Undefined when the run takes nothing of it any more: ended too long ago, or its
     * token run out.
     */
    async function report(
        { run, environment, action }: SentRun,
        by: 'url' | 'fallback',
        { title, note, runUrl, report: id, status, requestedBy }: ReturnType<typeof read>['kept'],
        takenSince: Date
    ): Promise<Answer | undefined> {
        const reporter: ReportedBy = {
            source: 'legacy_shim',
            report: id,
            takenSince,
            status,
            redraw: redraw(run),
            ...(title && { title }),
            ...(requestedBy && { requestedBy })
        }
        const said = joinReportedWords({ title, note })
        const details = {
            ...(said && { note: storedText(said, MAX_NOTE_LENGTH) }),
            ...(runUrl && { links: [{ label: 'Deploy run', url: runUrl }] })
        }
        // A protected environment is ended only by a report that names its run. A run that Grant cannot read
        // is ended by none.
        const mayEnd = action !== undefined && (by === 'url' || environment?.protected !== true)
        const result = await finishRunByReport(callbacks, run, { status, ...details }, reporter, { mayEnd })

        if (result.ok) return recorded('run_ended')
        if (result.status === 503) return BUSY
        if (takes(await store.listRunEvents(run.id), id, takenSince).length > 0) return recorded('run_noted')

        // It has a result of its own, or takes none: the report is added to its history.
        const current = await callbacks.results.getRunDetail(run.id)
        if (!current) return undefined
        const noted = await noteRunByReport(callbacks, current, details, reporter)

        if (noted.ok) return recorded('run_noted')

        return noted.status === 503 ? BUSY : undefined
    }

    return async (orgId: string, body: Record<string, unknown>): Promise<Answer> => {
        const repository = typeof body.repository === 'string' ? body.repository : ''
        const found = await projectOf(orgId, repository)

        if (!found.ok) return found.answer

        const { project, types } = found
        const status = STATUSES[typeof body.status === 'string' ? body.status : '']

        if (!status) return refused('status must be "success", "failure" or "cancelled"')

        const names = { action: nameGiven(body.action), environment: nameGiven(body.environment) }

        // Read as not given, it would let the report end a run of any action or environment.
        if (names.action === null || names.environment === null) {
            return refused('action and environment must be text: send the id or the name, or leave it out')
        }

        const tag = typeof body.release_tag === 'string' ? body.release_tag : ''
        const usable = tag !== '' && tag.length <= MAX_TAG_LENGTH && !hasUnsafeChars(tag)
        const scope = { orgId }
        const matching = usable
            ? (
                  await Promise.all(types.map(({ id }) => store.findRelease(scope, project.id, id, tag)))
              ).filter((release) => release !== undefined)
            : []

        if (matching.length === 0) {
            const match = matchReleaseType(types, { tag, source: { kind: 'api' }, branch: null })

            if (!match.ok && match.reason === 'no_match') {
                const patterns = match.expected.map(({ pattern }) => pattern)

                return notARelease(tag.slice(0, 200), repository, patterns)
            }

            return refused(
                `Grant has no release "${tag.slice(0, 200)}" of ${repository}, so there is nothing to record the result on. Announce it first.`
            )
        }

        const { kept, about } = read(body, status, { action: names.action, environment: names.environment })
        const releaseIds = matching.map(({ id }) => id)
        const rows = await sentRuns(orgId, project.id, releaseIds)
        const now = await callbacks.clock.now()
        const [ofRuns, ofReleases] = await Promise.all([
            Promise.all(rows.map(({ run }) => store.listRunEvents(run.id))),
            Promise.all(releaseIds.map((id) => store.listReleaseEvents(scope, id)))
        ])
        const loaded = rows.map((sent, at): Sent => ({ ...sent, reported: ofRuns[at]?.some(isReport) }))
        // Only a URL that one run has tells this deploy from another that sends the same words. What was kept
        // for the release before Grant knew that URL is then not that run's: only its own history counts.
        const [ownRun, ...others] = runsWithUrl(loaded, about)
        const ownUrl = ownRun !== undefined && others.length === 0
        const takenSince = ownUrl ? new Date(0) : new Date(now.getTime() - REPEAT_WINDOW_MS)
        const histories = ownUrl ? [ofRuns[loaded.indexOf(ownRun)] ?? []] : [...ofRuns, ...ofReleases]
        const before = histories.flatMap((events) => takes(events, kept.report, takenSince))
        const where = { project: project.slug, tag: tag.slice(0, 200) }

        if (before.length > 0) {
            const at = Math.max(...before.map(({ createdAt }) => createdAt.getTime()))
            const since = loaded.filter((sent) => sent.createdAt.getTime() > at && isOpen(sent, now))

            // It may be that run's own result, in the words of the one before: someone has to see why it stays.
            if (!ownUrl && since.length > 0) {
                log.warn(
                    { ...where, runs: since.map(({ run }) => run.id) },
                    'a deploy result of the older release route repeats one taken in the last 15 minutes: it was not applied to a run opened since'
                )
            }

            return recorded('repeated')
        }

        // Only a run that can be meant is asked what it was admitted as.
        const admitted = admittedAs(orgId)
        const runs = await Promise.all(
            loaded.map(
                async (sent): Promise<Sent> =>
                    mayBeMeant(sent, about, now) ? { ...sent, ...(await admitted(sent.run.id)) } : sent
            )
        )
        const choice = chooseRun(runs, about, now)

        if (choice.kind === 'run') {
            const { id } = choice.sent.run

            if (choice.by === 'fallback') {
                log.warn(
                    { ...where, run: id },
                    'a deploy result of the older release route had no URL of one run alone: it was taken for the only run it can be about'
                )
            }

            const answer = await report(choice.sent, choice.by, kept, takenSince)
            if (answer) return answer
        }

        if (choice.kind === 'several') {
            log.warn(
                { ...where, runs: choice.runs.map(({ run }) => run.id) },
                'a deploy result of the older release route fits more than one run: it ended none, and was recorded for the release'
            )
        }

        if (choice.kind === 'none' && choice.mightBe) {
            log.warn(
                { ...where, run: choice.mightBe.run.id },
                'a deploy result of the older release route might have been of a run it cannot be tied to, a checklist or one whose URL Grant does not know yet: it was recorded for the release'
            )
        }

        if (choice.kind === 'none' && choice.over) {
            log.warn(
                { ...where, runs: choice.over.map(({ run }) => run.id) },
                'a deploy result of the older release route has a URL that several runs share, and none of them can take it: it was recorded for the release'
            )
        }

        if (choice.kind === 'none' && choice.ruledOut) {
            log.warn(
                { ...where, runs: choice.ruledOut.map(({ run }) => run.id) },
                'a deploy result of the older release route has the URL of a run of another action or environment than it names: it ended none, and was recorded for the release'
            )
        }

        const releaseId =
            choice.kind === 'run'
                ? choice.sent.releaseId
                : releaseIds.length === 1
                  ? releaseIds[0]
                  : undefined

        if (!releaseId) {
            return refused(
                `More than one release of ${repository} has the tag "${tag.slice(0, 200)}", and the result cannot be tied to one of them. Send the run_url of the run, or give the release types of project ${project.slug} tag patterns that do not share a tag.`
            )
        }

        const added = await store.addExternalResult(scope, releaseId, kept, LEGACY_ACTOR, now, takenSince)

        return recorded(added ? 'external_result' : 'repeated')
    }
}
