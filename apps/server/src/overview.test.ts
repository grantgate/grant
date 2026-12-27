// SPDX-License-Identifier: Apache-2.0
// The blocks of an organization's front page on SQLite.

import { SCHEMA_VERSION } from '@grantgate/config-model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import type { environmentMatrix, needsYouList, runningNow } from './overview.docs.ts'
import { type OverviewOptions, RUNNING_SHOWN } from './overview.ts'
import { ACTIVE_LOOKED, NEEDS_SHOWN } from './overview-needs.ts'
import {
    answer,
    appFor,
    approve,
    approver,
    BASE,
    clock,
    exec,
    grant,
    ids,
    orgId,
    person,
    projectId,
    publish,
    releaseId,
    requester,
    requestTime,
    rev,
    scope,
    setUp,
    start,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'
import { madeOnce } from './run-mine.ts'

beforeEach(setUp)
afterEach(tearDown)

const log = { error: () => {} }
const build = (over: Partial<OverviewOptions['store']> = {}) =>
    appFor({ overview: { store: { ...store, ...over }, clock, ids, log } })

async function block<Body>(path: string, { by = requester as string | null, app = build() } = {}) {
    const response = await app.request(`${BASE}/api/v1/overview${path}`, {
        headers: { ...(by && { cookie: `__Host-grant_session=${by}` }) }
    })
    return { http: response.status, headers: response.headers, body: (await response.json()) as Body }
}
const running = (options = {}) => block<z.infer<typeof runningNow>>('/running', options)

/** A run that was not asked to be approved: it is queued. */
async function queued() {
    await publish({ action: { guards: {} } })
    const started = await answer(start())
    expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })
    return started.run?.id as string
}

describe('what is running now', () => {
    it('gives the queued and running runs, named as the list of runs names them, and no other', async () => {
        await waiting()
        exec("UPDATE run SET status = 'rejected'")
        await waiting()
        const id = await queued()

        const { http, headers, body } = await running()

        expect([http, headers.get('cache-control')]).toEqual([200, 'no-store'])
        expect(body.more).toBe(false)
        expect(body.items).toEqual([
            expect.objectContaining({
                id,
                status: 'queued',
                action: expect.objectContaining({ id: 'ship', label: 'Ship' }),
                release: expect.objectContaining({ id: releaseId, tag: 'v1.2.0' }),
                requester: expect.objectContaining({ name: 'A' })
            })
        ])
        exec("UPDATE run SET status = 'running' WHERE id = ?", id)
        expect((await running()).body.items).toMatchObject([{ id, status: 'running' }])
    })

    it('says that there are more than it gives', async () => {
        await queued()
        const [one] = await store.listActiveRuns({ orgId }, 1)
        const many = Array.from({ length: RUNNING_SHOWN + 1 }, () => ({ ...one, id: ids.next() }))

        const { body } = await running({ app: build({ listActiveRuns: async () => many as never }) })

        expect([body.items.length, body.more]).toEqual([RUNNING_SHOWN, true])
    })

    it('is for members of the organization, each of their own', async () => {
        await queued()

        expect((await running({ by: null })).http).toBe(401)
        expect((await running({ by: person('owner', { org: ids.next() }) })).body.items).toEqual([])
    })
})

describe('what is in each environment', () => {
    const environments = (query = '', options = {}) =>
        block<z.infer<typeof environmentMatrix>>(`/environments${query}`, options)
    const project = async (slug: string, org = orgId) => {
        const id = ids.next()
        await store.createProject({ id, orgId: org, slug, name: slug, now: requestTime })
        return id
    }

    it('gives each project its published environments, what succeeded there last and the newest run', async () => {
        await publish({ action: { guards: {} }, environments: [{ id: 'production', name: 'Production' }] })
        const done = (await answer(start())).run?.id as string
        const finishedAt = clock.now().toISOString()
        exec("UPDATE run SET status = 'succeeded', finished_at = ? WHERE id = ?", finishedAt, done)

        const { http, headers, body } = await environments()

        expect([http, headers.get('cache-control'), body.nextCursor]).toEqual([200, 'no-store', null])
        const newest = { id: done, number: 1, status: 'succeeded', createdAt: expect.any(String) }
        expect(body.items).toEqual([
            {
                id: projectId,
                slug: 'web',
                name: 'Web',
                environments: [
                    {
                        id: 'staging',
                        name: 'Staging',
                        color: expect.any(String),
                        protected: false,
                        lastSucceeded: {
                            run: { id: done, number: 1, finishedAt },
                            release: { id: releaseId, tag: 'v1.2.0', version: '1.2.0' }
                        },
                        newest
                    },
                    expect.objectContaining({ id: 'production', lastSucceeded: null, newest: null })
                ]
            }
        ])
    })

    it('pages the projects by slug, leaves out archived ones and shows the unpublished with nothing', async () => {
        await project('app')
        const old = await project('old')
        await store.setProjectArchived(orgId, old, true, requestTime)

        const first = await environments('?limit=1')
        const second = await environments(`?limit=1&cursor=${first.body.nextCursor}`)

        expect(first.body.items).toEqual([expect.objectContaining({ slug: 'app', environments: [] })])
        expect(second.body.items.map(({ slug }) => slug)).toEqual(['web'])
        expect(second.body.nextCursor).toBeNull()
        expect((await environments('?limit=0')).http).toBe(422)
        expect((await environments('?cursor=nope')).http).toBe(422)
    })

    it('is for members of the organization, each of their own', async () => {
        expect((await environments('', { by: null })).http).toBe(401)
        const outsider = { by: person('owner', { org: ids.next() }) }
        expect((await environments('', outsider)).body.items).toEqual([])
    })
})

describe('what needs you', () => {
    const needs = async (by: string = requester, app = build()) =>
        (await block<z.infer<typeof needsYouList>>('/needs-you', { by, app })).body
    const kinds = async (by: string) => (await needs(by)).items.map(({ kind }) => kind)
    const ago = (minutes: number) => new Date(clock.now().getTime() - minutes * 60_000).toISOString()
    const checklist = { items: [{ id: 'check', text: 'Check it' }] }

    it('lists an approval that waits for you until you give it, and never for who asked', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        // Two who may approve, or the run could not be asked for at all.
        person('admin')
        const id = await waiting()
        const deployer = person('member')
        await grant(deployer, ['deployer'])

        expect((await needs(approver)).items).toEqual([
            expect.objectContaining({ kind: 'approval', run: expect.objectContaining({ id }) })
        ])
        expect([await kinds(requester), await kinds(deployer)]).toEqual([[], []])
        await approve(approver, id)
        expect(await kinds(approver)).toEqual([])
    })

    it('lists an approval that asks for a passkey first', async () => {
        await publish({ environment: { protected: true } })
        await waiting()
        const stale = person('admin', { at: new Date(requestTime.getTime() - 30 * 60_000) })

        expect(await kinds(stale)).toEqual(['approval'])
    })

    it('lists a configuration change for who may publish it and did not write it', async () => {
        const draft = { id: ids.next(), orgId, projectId, baseRevisionId: rev, authorId: requester }
        const document = (await store.getPublished(projectId))?.document
        await store.openDraft({ ...draft, document, schemaVersion: SCHEMA_VERSION, now: requestTime })
        const summary = { added: 0, changed: 0, removed: 0, touchesProtected: true, items: [] }
        expect(await store.requestApproval(draft.id, 1, summary as never, requestTime, requester)).toBe(true)
        const deployer = person('member')
        await grant(deployer, ['deployer'])

        expect((await needs(approver)).items).toEqual([
            {
                kind: 'config_approval',
                since: requestTime.toISOString(),
                project: { id: projectId, slug: 'web', name: 'Web' },
                revisionId: draft.id,
                submittedBy: { id: requester, name: 'A' }
            }
        ])
        expect([await kinds(requester), await kinds(deployer)]).toEqual([[], []])
        await store.setProjectArchived(orgId, projectId, true, requestTime)
        expect(await kinds(approver)).toEqual([])
    })

    it('lists a run you may finish by hand while it runs', async () => {
        await publish({ action: { guards: {}, executor: { kind: 'manual.checklist', config: checklist } } })
        const id = (await answer(start())).run?.id as string
        exec("UPDATE run SET status = 'running', started_at = ? WHERE id = ?", ago(1), id)
        const viewer = person('member')

        expect((await needs()).items).toEqual([
            expect.objectContaining({ kind: 'hand_work', run: expect.objectContaining({ id }) })
        ])
        expect(await kinds(viewer)).toEqual([])
        exec("UPDATE run SET status = 'succeeded' WHERE id = ?", id)
        expect(await kinds(requester)).toEqual([])
    })

    it('lists your own runs that failed in the last day and that went quiet, oldest first', async () => {
        await publish({ action: { guards: {} } })
        const failed = (await answer(start())).run?.id as string
        const ended = 'UPDATE run SET finished_at = ?, updated_at = ? WHERE id = ?'
        exec("UPDATE run SET status = 'failed' WHERE id = ?", failed)
        exec(ended, ago(90), ago(90), failed)
        const quiet = (await answer(start())).run?.id as string
        exec('UPDATE run_event SET created_at = ? WHERE run_id = ?', ago(20), quiet)
        const other = person('admin')

        const { items, more } = await needs()

        expect([items.map(({ kind }) => kind), more]).toEqual([['failed', 'stalled'], false])
        expect(items.map((item) => ('run' in item ? item.run.id : ''))).toEqual([failed, quiet])
        expect(await kinds(other)).toEqual([])
        exec('UPDATE run_event SET created_at = ? WHERE run_id = ?', ago(10), quiet)
        exec(ended, ago(25 * 60), ago(25 * 60), failed)
        expect(await kinds(requester)).toEqual([])
        // Heard of late: the day counts from when Grant recorded it, not from the time its provider gives.
        const late = ago(5)
        exec(ended, ago(30 * 60), late, failed)
        expect((await needs()).items).toEqual([expect.objectContaining({ kind: 'failed', since: late })])
    })

    it('lists a run whose action is gone for who may still end it as failed', async () => {
        await publish({ action: { guards: {}, executor: { kind: 'manual.checklist', config: checklist } } })
        const id = (await answer(start())).run?.id as string
        exec("UPDATE run SET status = 'running', started_at = ? WHERE id = ?", ago(1), id)
        const deployer = person('member')
        await grant(deployer, ['deployer'])
        const admin = person('member')
        await grant(admin, ['project_admin'])
        await publish({ action: { id: 'other', guards: {} } })

        expect((await needs(admin)).items).toEqual([
            expect.objectContaining({ kind: 'hand_work', run: expect.objectContaining({ id }) })
        ])
        expect(await needs(deployer)).toEqual({ items: [], more: false })
    })

    it('says nothing of runs where you have no role, however many or unreadable', async () => {
        await publish({ action: { guards: {}, executor: { kind: 'manual.checklist', config: checklist } } })
        const id = (await answer(start())).run?.id as string
        exec("UPDATE run SET status = 'running', started_at = ? WHERE id = ?", ago(1), id)
        const [one] = await store.listActiveRuns(scope, 1)
        const many = Array.from({ length: ACTIVE_LOOKED + 1 }, () => ({ ...one, id: ids.next() }))
        const viewer = person('member')
        const crowded = build({
            listActiveRuns: async (_, __, which) => (which?.actorId ? [] : (many as never))
        })

        expect(await needs(viewer, crowded)).toEqual({ items: [], more: false })
        // A viewer only reads, as a member with no role does.
        const reader = person('member')
        await grant(reader, ['viewer'])
        expect(await needs(reader, crowded)).toEqual({ items: [], more: false })
        exec("UPDATE config_revision SET document = '{}' WHERE id = ?", rev)
        expect([await needs(viewer), await needs(reader)]).toEqual([
            { items: [], more: false },
            { items: [], more: false }
        ])
        expect(await needs(requester, logged().app)).toEqual({ items: [], more: true })
    })

    it('lists a run for a viewer only where its checklist names viewers', async () => {
        const config = { ...checklist, completedBy: ['viewer'] }
        await publish({ action: { guards: {}, executor: { kind: 'manual.checklist', config } } })
        const id = (await answer(start())).run?.id as string
        exec("UPDATE run SET status = 'running', started_at = ? WHERE id = ?", ago(1), id)
        const reader = person('member')
        await grant(reader, ['viewer'])

        expect(await kinds(reader)).toEqual(['hand_work'])
        expect(await kinds(person('member'))).toEqual([])
    })

    it('lists a run once, as the later look found it', async () => {
        await publish()
        await waiting()
        const [run] = await store.listWaitingRuns(scope, 1)
        const moved = build({ listFailedRunsBy: async () => [{ ...run, status: 'failed' }] as never })

        expect((await needs(approver, moved)).items.map(({ kind }) => kind)).toEqual(['failed'])
    })

    it('fails the block when a read fails for another reason than a damaged row', async () => {
        await publish()
        await waiting()
        const lost = build({
            getRunAdmission: async () => {
                throw new Error('connection lost')
            }
        })

        expect((await block('/needs-you', { by: approver, app: lost })).http).toBe(500)
    })

    it('reads again what could not be read', async () => {
        let tried = 0
        const read = madeOnce({})(async (id: string) => {
            if (!tried++) throw new Error('connection lost')
            return id
        })

        await expect(read('a')).rejects.toThrow('connection lost')
        expect([await read('a'), await read('a'), tried]).toEqual(['a', 'a', 2])
    })

    const ci = { kind: 'http.request', config: { url: 'https://ci.acme.test/go', method: 'POST' } }
    /** An app that keeps what it logs, with these reads in place of the store's. */
    function logged(over: Partial<OverviewOptions['store']> = {}) {
        const lines: object[] = []
        const log = { error: (at: object) => void lines.push(at) }

        return { lines, app: appFor({ overview: { store: { ...store, ...over }, clock, ids, log } }) }
    }

    it('hears of a run from each status check that is answered, and not from one that fails', async () => {
        await publish({ action: { guards: {}, executor: ci, result: { mode: 'callback' } } })
        const id = (await answer(start())).run?.id as string
        exec('UPDATE run_event SET created_at = ? WHERE run_id = ?', ago(40), id)
        const checked = (statusCheck: object, at = ago(1)) =>
            exec(
                "UPDATE run SET status = 'running', executor_state = ?, updated_at = ? WHERE id = ?",
                JSON.stringify({ statusCheck }),
                at,
                id
            )
        const answered = { providerStatus: 'in_progress', unchanged: 9 }

        checked(answered)
        expect(await kinds(requester)).toEqual([])
        checked({ ...answered, error: { code: 'provider_down', message: 'No answer.' } })
        expect(await kinds(requester)).toEqual(['stalled'])
        // Looked at, with nothing to ask.
        checked({ unchanged: 9 })
        expect(await kinds(requester)).toEqual(['stalled'])
        const last = ago(20)
        checked(answered, last)
        expect((await needs()).items).toEqual([expect.objectContaining({ kind: 'stalled', since: last })])
    })

    it('never calls a run stalled that a person finishes, whether or not it is you', async () => {
        const config = { ...checklist, completedBy: ['builder'] }
        await publish({ action: { guards: {}, executor: { kind: 'manual.checklist', config } } })
        const asker = person('member')
        await grant(asker, ['deployer'])
        const id = (await answer(start(asker))).run?.id as string
        exec("UPDATE run SET status = 'running', started_at = ? WHERE id = ?", ago(40), id)
        exec('UPDATE run_event SET created_at = ? WHERE run_id = ?', ago(40), id)

        expect(await needs(asker)).toEqual({ items: [], more: false })
        expect(await kinds(requester)).toEqual(['hand_work'])
    })

    it('judges no waiting run of a project where you may not approve', async () => {
        await publish()
        await waiting()
        const judged = vi.fn(store.getRunDecisionRevision)
        const viewer = person('member')

        expect((await needs(viewer, build({ getRunDecisionRevision: judged }))).items).toEqual([])
        expect(judged).not.toHaveBeenCalled()
        expect((await needs(approver, build({ getRunDecisionRevision: judged }))).items).toHaveLength(1)
        expect(judged).toHaveBeenCalled()
    })

    it('judges again what moved while it was read, and says when it keeps moving', async () => {
        await publish({ action: { guards: {}, executor: { kind: 'manual.checklist', config: checklist } } })
        const id = (await answer(start())).run?.id as string
        exec("UPDATE run SET status = 'running', started_at = ? WHERE id = ?", ago(1), id)
        /** The published revision reads as superseded the first `times` it is read. */
        const moving = (times: number): OverviewOptions['store']['getRevision'] => {
            let read = 0

            return async (revisionId, within) => {
                const revision = await store.getRevision(revisionId, within)
                return revision && read++ < times ? { ...revision, status: 'superseded' } : revision
            }
        }

        const { items, more } = await needs(requester, build({ getRevision: moving(1) }))

        expect([items.map(({ kind }) => kind), more]).toEqual([['hand_work'], false])
        expect(await needs(requester, build({ getRevision: moving(100) }))).toEqual({ items: [], more: true })
    })

    it('leaves out a run it cannot read and answers with the rest, saying so', async () => {
        await publish()
        const id = await waiting()
        const broken = logged({
            getRunAdmission: async () => {
                throw new SyntaxError('Unexpected token in "text that is nobody’s business"')
            }
        })

        expect(await needs(approver, broken.app)).toEqual({ items: [], more: true })
        expect(broken.lines).toEqual([{ runId: id, projectId, cause: 'SyntaxError' }])

        // Not what was published: its hash says so.
        exec("UPDATE config_revision SET document = '{}' WHERE id = ?", rev)
        const damaged = logged()

        expect(await needs(approver, damaged.app)).toEqual({ items: [], more: true })
        expect(damaged.lines).toContainEqual({ runId: id, projectId })
    })

    it('leaves out a waiting change it cannot read, and says so', async () => {
        const draft = { id: ids.next(), orgId, projectId, baseRevisionId: rev, authorId: requester }
        const document = (await store.getPublished(projectId))?.document
        await store.openDraft({ ...draft, document, schemaVersion: SCHEMA_VERSION, now: requestTime })
        const summary = { added: 0, changed: 0, removed: 0, touchesProtected: true, items: [] }
        await store.requestApproval(draft.id, 1, summary as never, requestTime, requester)
        // The database refuses such a row itself, so it is the read that is made to say so.
        const broken = logged({
            listPendingRevisions: async (within) => {
                const found = await store.listPendingRevisions(within)
                return found.map((each) => ({ ...each, editors: null }))
            }
        })

        expect(await needs(approver, broken.app)).toEqual({ items: [], more: true })
        expect(broken.lines).toEqual([{ projectId, revisionId: draft.id }])
        // Nothing of it for who could not publish it.
        expect(await needs(person('member'), broken.app)).toEqual({ items: [], more: false })
        const timeless = logged({
            listPendingRevisions: async (within) => {
                const found = await store.listPendingRevisions(within)
                return found.map((each) => ({ ...each, submittedAt: new Date('damaged') }))
            }
        })
        expect(await needs(approver, timeless.app)).toEqual({ items: [], more: true })
    })

    it('says that there are more than it gives', async () => {
        await publish({ action: { guards: {} } })
        const id = (await answer(start())).run?.id as string
        exec("UPDATE run SET status = 'failed', finished_at = ? WHERE id = ?", ago(1), id)
        const [one] = await store.listFailedRunsBy(scope, `user:${requester}`, {
            since: new Date(0),
            createdSince: new Date(0),
            limit: 1
        })
        const many = Array.from({ length: NEEDS_SHOWN + 1 }, () => ({ ...one, id: ids.next() }))

        const body = await needs(requester, build({ listFailedRunsBy: async () => many as never }))

        expect([body.items.length, body.more]).toEqual([NEEDS_SHOWN, true])
    })

    it('is for members of the organization, each of their own', async () => {
        await waiting()

        expect((await block('/needs-you', { by: null })).http).toBe(401)
        expect((await needs(person('owner', { org: ids.next() }))).items).toEqual([])
    })
})
