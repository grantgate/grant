// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    approve,
    approver,
    COMMENT,
    evaluate,
    exec,
    grant,
    ids,
    oneApproval,
    orgId,
    person,
    projectId,
    publish,
    releaseId,
    requester,
    requestTime,
    rev,
    rows,
    type Store,
    scope,
    sessions,
    setUp,
    start,
    store,
    tearDown,
    votes,
    waiting
} from './run-decision.fixtures.ts'

const refused = (status: number, code: string, more: object = {}) => ({
    kind: 'refused',
    problem: { status, code, ...more }
})

/** Judge a rejection and, when it is allowed, have the store take the evidence. */
async function decide(user: string, runId: string) {
    const judged = await evaluate(user, runId)
    if (judged.kind === 'ready') expect(await store.commitRunRejection(scope, judged.evidence)).toBe(true)
    return judged
}

beforeEach(setUp)
afterEach(tearDown)

describe('evaluateRunDecision', () => {
    it('builds the exact evidence, which the store takes as it is', async () => {
        const runId = await waiting()
        const revision = await store.getRunDecisionRevision({ orgId, projectId }, rev)
        const signedIn = sessions.get(approver)
        const release = await store.getRelease(scope, releaseId)
        const judged = await evaluate(approver, runId)
        expect(judged).toEqual({
            kind: 'ready',
            status: 'rejected',
            approvals: 0,
            evidence: {
                voteId: expect.any(String),
                runId,
                projectId,
                runVersion: 1,
                requesterActorId: `user:${requester}`,
                actionId: 'ship',
                environmentId: 'staging',
                approvalsRequired: 1,
                expiresAt: new Date(requestTime.getTime() + 86_400_000),
                approvedBy: [],
                observed: [
                    {
                        userId: approver,
                        membership: expect.objectContaining({
                            orgRole: 'admin',
                            verifiedEmail: null,
                            projectRoles: []
                        })
                    }
                ],
                session: {
                    sessionId: signedIn?.id,
                    userId: approver,
                    createdAt: signedIn?.at,
                    validUntil: (signedIn?.at.getTime() as number) + 3_600_000
                },
                admittedRevisionId: rev,
                admittedHash: revision?.documentHash,
                admittedDocument: revision?.document,
                policyRevisionId: rev,
                policyHash: revision?.documentHash,
                policyDocument: revision?.document,
                releaseId,
                releaseRevision: 1,
                releaseRowVersion: release?.rowVersion,
                stepUpUntil: null,
                comment: COMMENT
            }
        })
        if (judged.kind !== 'ready') return
        expect((await start()).status).toBe(409)
        expect(await store.commitRunRejection(scope, judged.evidence)).toBe(true)
        expect(votes()).toMatchObject([
            { id: judged.evidence.voteId, approver_id: approver, comment: COMMENT, step_up_at: null }
        ])
        expect(await store.getRun(runId)).toMatchObject({ status: 'rejected', version: 2 })
        await waiting()
    })

    it.each([
        ['an organization owner', undefined, () => person('owner')],
        ['an organization admin', undefined, () => person('admin')],
        ['a project approver', undefined, (id: string) => grant(id, ['approver'])],
        ['a member without a role', 'auth.forbidden', () => undefined],
        ['a project deployer', 'auth.forbidden', (id: string) => grant(id, ['deployer'])],
        [
            'an expired approver',
            'auth.forbidden',
            (id: string) => grant(id, ['approver'], new Date(Date.now() - 1000))
        ],
        [
            'someone who just left the organization',
            'not_found',
            (id: string) => void exec('DELETE FROM auth_member WHERE user_id = ?', id)
        ]
    ])('judges %s by live membership and roles', async (_who, code, arrange) => {
        const runId = await waiting()
        const member = person('member')
        // The first two make their own person; the others change the member.
        const made = await arrange(member)
        const judged = await decide(typeof made === 'string' ? made : member, runId)
        expect(judged).toMatchObject(
            code === undefined
                ? { kind: 'ready' }
                : code === 'not_found'
                  ? refused(404, code)
                  : refused(403, code, { permission: 'run.approve' })
        )
        expect(votes()).toHaveLength(code ? 0 : 1)
    })

    it.each([true, false])(
        'matches the allowlist only by a verified email (verified: %s)',
        async (verified) => {
            const member = person('member')
            await grant(member, ['approver'])
            exec('UPDATE auth_user SET email_verified = 1 WHERE id = ?', member)
            await publish({
                action: { guards: { ...oneApproval, approve: { users: [`${member}@acme.test`] } } }
            })
            const runId = await waiting()
            exec('UPDATE auth_user SET email_verified = ? WHERE id = ?', Number(verified), member)
            expect(await decide(approver, runId)).toMatchObject(refused(403, 'approval.not_eligible'))
            expect(await decide(member, runId)).toMatchObject(
                verified ? { kind: 'ready' } : refused(403, 'approval.not_eligible')
            )
        }
    )

    it('offers cancelling to a requester who would reject their own run, not approve it', async () => {
        const runId = await waiting()
        const detail = (text: unknown) => ({ problem: { code: 'approval.self_approval', detail: text } })
        const cancelIt = expect.stringContaining('cancel it')
        expect(await evaluate(requester, runId, 'rejected')).toMatchObject(detail(cancelIt))
        expect(await evaluate(requester, runId, 'approved')).toMatchObject(
            detail('Ask another eligible approver to approve or reject it.')
        )
    })

    it.each([undefined, false])('applies the self-approval policy (prevent: %s)', async (prevent) => {
        await publish({ environment: { policies: { approvals: { preventSelfApproval: prevent } } } })
        const runId = await waiting()
        expect(await decide(requester, runId)).toMatchObject(
            prevent === false ? { kind: 'ready' } : refused(403, 'approval.self_approval')
        )
    })

    it.each([
        ['a protected environment', { environment: { protected: true } }],
        ['the action guard', { action: { guards: { ...oneApproval, stepUp: true } } }],
        ['the environment guard', { environment: { policies: { stepUp: true } } }]
    ])('asks for a fresh sign-in under %s', async (_guard, patch) => {
        await publish(patch)
        const runId = await waiting()
        // Fixed instants, so a step of the host's clock changes nothing. The app's clock is `requestTime`.
        const at = (ms: number) => new Date(requestTime.getTime() + ms)
        const judgedAt = (user: string, ms: number) =>
            evaluate(user, runId, 'rejected', { databaseTime: async () => at(ms) })
        // Stale by either clock, then expiring: fresh by the app's, not by a database's a second ahead.
        const stale = person('admin', { at: at(-400_000) })
        const expiring = person('admin', { at: at(-299_500) })
        const asked = refused(403, 'auth.step_up_required', {
            detail: expect.stringContaining('from the last 5 minutes')
        })
        for (const user of [stale, expiring]) expect(await judgedAt(user, 1000)).toMatchObject(asked)
        // Stale by the app's clock alone, as when the database's clock is behind.
        expect(await judgedAt(stale, -200_000)).toMatchObject(asked)
        expect(votes()).toEqual([])
        const signedIn = sessions.get(approver)?.at as Date
        // Five minutes, its last millisecond included.
        expect(await decide(approver, runId)).toMatchObject({
            kind: 'ready',
            evidence: { stepUpUntil: signedIn.getTime() + 300_001 }
        })
        expect(votes()[0]?.step_up_at).toBe(signedIn.toISOString())
    })

    it('refuses a session whose lifetime has ended by the database’s clock', async () => {
        const runId = await waiting()
        // Sessions last an hour: live by the app's clock, ended by a database's a second ahead of it.
        const ended = person('admin', { at: new Date(requestTime.getTime() - 3_599_500) })
        const databaseTime = async () => new Date(requestTime.getTime() + 1000)
        expect(await evaluate(ended, runId, 'rejected', { databaseTime })).toMatchObject(
            refused(409, 'auth.session_changed')
        )
        expect(votes()).toEqual([])
    })

    it('answers not found alike for unknown runs and other organizations’ runs', async () => {
        const runId = await waiting()
        const outsider = person('owner', { org: ids.next() })
        const hidden = [await evaluate(outsider, runId), await evaluate(approver, ids.next())]
        exec('UPDATE project SET org_id = ? WHERE id = ?', ids.next(), projectId)
        hidden.push(await evaluate(approver, runId))
        for (const judged of hidden) expect(judged).toMatchObject(refused(404, 'not_found'))
        expect(new Set(hidden.map((judged) => JSON.stringify(judged))).size).toBe(1)
    })

    it.each([
        ["run SET expires_at = '2000-01-01T00:00:00.000Z'", refused(409, 'approval.expired')],
        ["run SET status = 'queued'", refused(409, 'run.invalid_transition', { run: { status: 'queued' } })],
        ["run SET action_id = 'absent'", refused(409, 'run.stale_revision')],
        ["run SET environment_id = 'absent'", refused(409, 'run.stale_revision')],
        ['release SET revision = 2', refused(409, 'run.stale_revision')],
        ['project SET published_revision_id = NULL', refused(409, 'run.stale_revision')],
        ["config_revision SET status = 'superseded'", refused(409, 'run.invalid_config')],
        [`config_revision SET document_hash = '${'0'.repeat(64)}'`, refused(409, 'run.invalid_config')],
        ["config_revision SET document = '{}'", refused(409, 'run.invalid_config')],
        ["run SET inputs = 'unreadable'", refused(409, 'run.invalid_config')],
        ['run SET expires_at = NULL', refused(409, 'run.invalid_config')],
        ['run SET approvals_required = 0', refused(409, 'run.invalid_config')]
    ])('writes nothing after UPDATE %s', async (change, expected) => {
        const runId = await waiting()
        exec(`UPDATE ${change}`)
        expect(await decide(approver, runId)).toMatchObject(expected)
        expect(votes()).toEqual([])
    })

    it('judges by the published revision, having verified the admitted one too', async () => {
        const [runId, admitted] = [await waiting(), rev]
        await publish({ action: { label: 'New caption' } })
        expect(await evaluate(approver, runId)).toMatchObject({
            kind: 'ready',
            evidence: { admittedRevisionId: admitted, policyRevisionId: rev }
        })
        const [kept] = rows(`SELECT document FROM config_revision WHERE id = '${admitted}'`)
        exec("UPDATE config_revision SET document = '{}' WHERE id = ?", admitted)
        expect(await evaluate(approver, runId)).toMatchObject(refused(409, 'run.invalid_config'))
        exec('UPDATE config_revision SET document = ? WHERE id = ?', kept?.document, admitted)
        // A later publish that leaves the run waiting does not stop the decision.
        expect(await decide(approver, runId)).toMatchObject({ kind: 'ready' })
        expect(await store.getRun(runId)).toMatchObject({ status: 'rejected' })
    })

    it('finds a run that a publish expired no longer waiting, and says what to do', async () => {
        const runId = await waiting()
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const judged = await evaluate(approver, runId)
        expect(judged).toMatchObject(refused(409, 'run.invalid_transition', { run: { status: 'expired' } }))
        expect(JSON.stringify(judged)).toContain('start a new run')
    })

    it('says so when the published revision moves while it reads, and judges the next time', async () => {
        const runId = await waiting()
        const getRunAdmission: Store['getRunAdmission'] = async (org, id) => {
            await publish({ action: { label: 'New caption' } })
            return store.getRunAdmission(org, id)
        }
        expect(await evaluate(approver, runId, 'rejected', { getRunAdmission })).toEqual({ kind: 'moved' })
        expect(await decide(approver, runId)).toMatchObject({ kind: 'ready' })
    })

    it('counts an earlier approval only while its voter is a member', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const other = person('admin')
        const runId = await waiting()
        await approve(other, runId)
        const judged = () => evaluate(approver, runId, 'approved')
        expect(await judged()).toMatchObject({ status: 'queued', completion: { approvals: 2 } })
        exec('DELETE FROM auth_member WHERE user_id = ?', other)
        expect(await judged()).toMatchObject({ kind: 'ready', approvals: 1, status: 'awaiting_approval' })
        // Short of the quorum, the store takes the count as reported.
        await approve(approver, runId)
    })

    it('gives no refusal from a publish that landed after it read the run', async () => {
        const runId = await waiting()
        let publishes = 0
        const getProject: Store['getProject'] = async (id) => {
            // Shuts the approver out, and so expires the run that was read as waiting.
            const guards = { ...oneApproval, approve: { users: ['b@acme.test'] } }
            if (publishes++ === 0) await publish({ action: { guards } })
            return store.getProject(id)
        }
        expect(await evaluate(approver, runId, 'rejected', { getProject })).toEqual({ kind: 'moved' })
        expect(await evaluate(approver, runId, 'rejected', { getProject })).toMatchObject(
            refused(409, 'run.invalid_transition', { run: { status: 'expired' } })
        )
    })

    it.each([
        ['run SET version = version', 'auth.step_up_required'],
        ["run SET expires_at = '2000-01-01T00:00:00.000Z'", 'approval.expired'],
        ['run SET expires_at = NULL', 'run.invalid_config'],
        ['run SET approvals_required = 0', 'run.invalid_config'],
        ["run SET action_id = 'absent'", 'run.stale_revision'],
        ["config_revision SET document = '{}'", 'run.invalid_config'],
        ['project SET published_revision_id = NULL', 'run.stale_revision']
    ])('drops the refusal after UPDATE %s (%s) if the run moves during a late read', async (change, code) => {
        await publish({ environment: { protected: true } })
        const runId = await waiting()
        // Signed in too long ago, so a run with nothing else wrong is refused for step-up.
        const user = person('admin', { at: new Date(requestTime.getTime() - 400_000) })
        exec(`UPDATE ${change}`)
        expect(await evaluate(user, runId)).toMatchObject({ kind: 'refused', problem: { code } })
        // As when another person's vote lands during that read.
        const getRunApprovalDecision = async () => {
            exec('UPDATE run SET version = version + 1')
            return undefined
        }
        expect(await evaluate(user, runId, 'rejected', { getRunApprovalDecision })).toEqual({ kind: 'moved' })
    })

    it('throws what reading the run again before a refusal throws', async () => {
        const runId = await waiting()
        exec('UPDATE release SET revision = 2')
        const lost = new Error('lost again')
        const getRunDetail = vi.fn().mockImplementationOnce(store.getRunDetail).mockRejectedValue(lost)
        await expect(evaluate(approver, runId, 'rejected', { getRunDetail })).rejects.toBe(lost)
    })

    it('reports a decision already stored, and hands the other voters to the store', async () => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        const [other, third] = [person('admin'), person('admin')]
        const runId = await waiting()
        await approve(other, runId)
        for (const decision of ['approved', 'rejected'] as const)
            expect(await evaluate(other, runId, decision)).toEqual({ kind: 'decided', decision: 'approved' })
        // Their approval can also land after that read, and is then found among the earlier voters.
        const unseen = { getRunApprovalDecision: async () => undefined }
        expect(await evaluate(other, runId, 'approved', unseen)).toEqual({
            kind: 'decided',
            decision: 'approved'
        })
        const member = expect.objectContaining({ orgRole: 'admin' })
        expect(await evaluate(approver, runId)).toMatchObject({
            evidence: {
                runVersion: 2,
                approvedBy: [other],
                observed: [
                    { userId: approver, membership: member },
                    { userId: other, membership: member }
                ]
            }
        })
        // An earlier voter who has left counts for nothing, and the store still takes the evidence.
        exec('DELETE FROM auth_member WHERE user_id = ?', other)
        expect(await decide(third, runId)).toMatchObject({
            evidence: { observed: [{ userId: third }, { userId: other, membership: null }] }
        })
        expect(await evaluate(third, runId)).toEqual({ kind: 'decided', decision: 'rejected' })
    })

    it.each([
        'getRunDetail',
        'getProject',
        'databaseTime',
        'listApprovalCandidates',
        'getRunApprovalDecision',
        'getRunAdmission',
        'getRunDecisionRevision',
        'getRevision',
        'getReleaseSummary',
        'listRunStandardApprovers'
    ] as const)('throws what %s throws, having written nothing', async (method) => {
        const runId = await waiting()
        const fail = async () => {
            throw new Error(`lost ${method}`)
        }
        await expect(evaluate(approver, runId, 'rejected', { [method]: fail })).rejects.toThrow(
            `lost ${method}`
        )
        expect(votes()).toEqual([])
    })
})
