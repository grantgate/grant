// SPDX-License-Identifier: Apache-2.0
// The people of an organization (12 §11.2, §12.3): owners and admins read its members, create an
// invitation link for an email address that is shown once, and read open invitations. Nobody else opens
// this page.

import { Button, Stamp, WarnIcon } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { ApiError, apiFor, type MemberView, ORG_ROLES, type OrgRole } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError, useAskAgainWhenRefused } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { Labelled } from './labelled.tsx'
import { type Found, Problems } from './problems.tsx'

const TITLE = 'Members'
const MANAGE = 'org.manage'
const ROLE_NAMES = { owner: 'Owner', admin: 'Admin', member: 'Member' } satisfies Record<OrgRole, string>
const ROLES: readonly { id: OrgRole; name: string }[] = ORG_ROLES.map((id) => ({
    id,
    name: ROLE_NAMES[id]
}))
const FIELDS = ['/email', '/role']

interface Issue {
    pointer?: string
    code?: string
    message?: string
}

const issuesOf = (error: unknown): Issue[] =>
    error instanceof ApiError && Array.isArray(error.body.errors) ? (error.body.errors as Issue[]) : []

const toFound = (issues: readonly Issue[]): Found[] =>
    issues.map((issue, at) => ({
        code: issue.code ?? `invalid-${at}`,
        severity: 'error',
        message: issue.message ?? 'Check this value.'
    }))

const foundAt = (error: unknown, pointer: string) =>
    toFound(issuesOf(error).filter((issue) => (issue.pointer ?? '') === pointer))

const roleName = (part: string) => (Object.hasOwn(ROLE_NAMES, part) ? ROLE_NAMES[part as OrgRole] : part)

/** The parts of a stored role, as its several names are written. */
export const roleParts = (role: string) =>
    role
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)

/** The role as people read it: one or several stored names, and anything unknown as it was stored. */
export const roleWords = (role: string) => roleParts(role).map(roleName).join(', ')

const when = (iso: string) => new Date(iso).toLocaleDateString()

const isOwner = (members: readonly MemberView[] | undefined, viewer: string) =>
    members?.some(({ userId, role }) => userId === viewer && roleParts(role).includes('owner')) ?? false

export function Members() {
    return (
        <OrgGate
            title={TITLE}
            permission={MANAGE}
            wide
            denied={
                <p>
                    Only owners and admins of the organization can see its members and invitations. Ask one of
                    them.
                </p>
            }
        >
            {(me, organization) => (
                <MemberList organization={organization} canManage={me.permissions.includes(MANAGE)} />
            )}
        </OrgGate>
    )
}

function MemberList({ organization, canManage }: { organization: PinnedOrganization; canManage: boolean }) {
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const { id: org, viewer, stopped, someoneElse } = organization
    const client = apiFor(org, viewer)
    const members = useQuery({
        queryKey: ['members', org, viewer],
        queryFn: () => client.members(),
        enabled: !stopped && canManage
    })
    const invitations = useQuery({
        queryKey: ['invitations', org, viewer],
        queryFn: () => client.invitations(),
        enabled: !stopped && canManage
    })
    useAskAgainOnError(members.error)
    useAskAgainOnError(invitations.error)

    const [email, setEmail] = useState('')
    const [role, setRole] = useState<OrgRole>('member')
    const [busy, setBusy] = useState(false)
    const [confirming, setConfirming] = useState(false)
    const [created, setCreated] = useState<{ link: string; email: string } | null>(null)
    const [failedInvite, setFailedInvite] = useState<{
        error: unknown
        email: string
        role: OrgRole
    } | null>(null)
    const [copied, setCopied] = useState(false)
    const [copyError, setCopyError] = useState<unknown>(null)
    const createdRef = useRef(created)
    const stoppedRef = useRef(stopped)
    const confirmingRef = useRef(false)
    const wasStopped = useRef(stopped)
    const epoch = useRef(0)

    createdRef.current = created

    if (stopped && !wasStopped.current) epoch.current += 1
    wasStopped.current = stopped
    stoppedRef.current = stopped

    // The link is an answer to one invitation, not something another person or organization keeps.
    useEffect(() => {
        if (!stopped) return

        createdRef.current = null
        setCreated(null)
        setCopied(false)
        setCopyError(null)
        if (!confirmingRef.current) setFailedInvite(null)
    }, [stopped])

    const offered = isOwner(members.data?.items, organization.viewer)
        ? ROLES
        : ROLES.filter((each) => each.id !== 'owner')
    const chosen = offered.some((each) => each.id === role) ? role : 'member'

    async function sendInvite(to: string, as: OrgRole) {
        if (stoppedRef.current) return

        const at = epoch.current

        setBusy(true)
        setFailedInvite(null)
        setCopyError(null)

        try {
            const made = await client.invite({ email: to, role: as })

            if (stoppedRef.current || epoch.current !== at) return
            createdRef.current = { link: made.link, email: made.invitation.email }
            setCreated(createdRef.current)
            setCopied(false)
            setEmail('')
            setRole('member')
        } catch (caught) {
            if (stoppedRef.current || epoch.current !== at) return
            askAgain(caught)
            setFailedInvite({ error: caught, email: to, role: as })
        } finally {
            void queryClient.invalidateQueries({ queryKey: ['invitations', org, viewer] })
            setBusy(false)
        }
    }

    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (busy || confirming || stopped || !canManage) return

        void sendInvite(email.trim(), chosen)
    }

    async function copyLink(link: string) {
        const stillShown = () => !stoppedRef.current && createdRef.current?.link === link

        if (!navigator.clipboard) {
            if (!stillShown()) return
            setCopied(false)
            setCopyError(
                new Error(
                    'This page cannot copy (it needs https). Select the link above and copy it yourself.'
                )
            )

            return
        }

        try {
            await navigator.clipboard.writeText(link)
            if (!stillShown()) return
            setCopyError(null)
            setCopied(true)
        } catch {
            if (!stillShown()) return
            setCopied(false)
            setCopyError(
                new Error('This page could not copy the link. Select it above and copy it yourself.')
            )
        }
    }

    const confirmInvite = failedInvite
        ? {
              userId: organization.viewer,
              begin: () => {
                  const asked = failedInvite
                  const at = epoch.current

                  confirmingRef.current = true
                  setConfirming(true)

                  return (confirmed: boolean) => {
                      confirmingRef.current = false
                      setConfirming(false)
                      if (stoppedRef.current || epoch.current !== at) {
                          setFailedInvite(null)
                          return
                      }
                      if (!confirmed) return
                      void sendInvite(asked.email, asked.role)
                  }
              }
          }
        : undefined

    const issues = issuesOf(failedInvite?.error)
    const fieldsOnly = issues.length > 0 && issues.every((issue) => FIELDS.includes(issue.pointer ?? ''))
    const otherIssues = toFound(issues.filter((issue) => !FIELDS.includes(issue.pointer ?? '')))

    return (
        <div className="space-y-4" hidden={someoneElse || !canManage}>
            <p className="lede">Who is in the organization, and who has been invited to join it.</p>

            {created && !stopped && (
                <div role="status" className="note note--care">
                    <WarnIcon />
                    <div className="note__body">
                        <p className="note__title">
                            Copy the invitation link for {created.email} now. Grant does not keep it, so it
                            cannot show it again.
                        </p>
                        <code className="break-all">{created.link}</code>
                        <div className="note__actions">
                            <Button onClick={() => void copyLink(created.link)}>
                                {copied ? 'Copied' : 'Copy'}
                            </Button>
                            <Button
                                onClick={() => {
                                    createdRef.current = null
                                    setCreated(null)
                                    setCopied(false)
                                    setCopyError(null)
                                }}
                            >
                                Done
                            </Button>
                        </div>
                    </div>
                </div>
            )}
            <ErrorNote error={copyError} />

            <form className="form" onSubmit={submit} noValidate>
                <h2 className="h">New invitation</h2>
                <p className="help">
                    Create a link they can use to join with the role you choose. It lasts 7 days and works
                    once.
                </p>
                <Labelled
                    label="Email"
                    help="The link is shown once after you create it. Pass it on yourself."
                    found={foundAt(failedInvite?.error, '/email')}
                >
                    {(tied) => (
                        <input
                            {...tied}
                            className="input"
                            type="email"
                            autoComplete="off"
                            maxLength={320}
                            placeholder="new.hire@acme.test"
                            value={email}
                            disabled={busy || confirming || stopped || !canManage}
                            onChange={(event) => {
                                setEmail(event.target.value)
                                setFailedInvite(null)
                            }}
                        />
                    )}
                </Labelled>
                <Labelled label="Role" found={foundAt(failedInvite?.error, '/role')}>
                    {(tied) => (
                        <select
                            {...tied}
                            className="input"
                            value={chosen}
                            disabled={busy || confirming || stopped || !canManage}
                            onChange={(event) => {
                                setRole(event.target.value as OrgRole)
                                setFailedInvite(null)
                            }}
                        >
                            {offered.map((each) => (
                                <option key={each.id} value={each.id}>
                                    {each.name}
                                </option>
                            ))}
                        </select>
                    )}
                </Labelled>
                <p className="help">
                    Creating a link for an admin or owner asks you to confirm with your passkey.
                </p>
                {failedInvite &&
                    (fieldsOnly ? (
                        <p role="alert" className="fault" hidden={stopped}>
                            Check the marked fields.
                        </p>
                    ) : (
                        <div hidden={stopped}>
                            <ErrorNote error={failedInvite.error} confirm={confirmInvite} />
                        </div>
                    ))}
                {otherIssues.length > 0 && <Problems found={otherIssues} />}
                <Button type="submit" variant="main" disabled={busy || confirming || stopped || !canManage}>
                    Create invitation link
                </Button>
            </form>

            <section className="space-y-4">
                <h2 className="h">Open invitations</h2>
                {invitations.isPending && <p>Loading invitations…</p>}
                <ErrorNote error={invitations.error}>
                    <button type="button" className="underline" onClick={() => void invitations.refetch()}>
                        Try again
                    </button>
                </ErrorNote>
                {invitations.data?.items.length === 0 && <p className="help">No open invitations.</p>}
                {invitations.data && invitations.data.items.length > 0 && (
                    <table className="ledger">
                        <thead>
                            <tr>
                                <th scope="col">Invitation</th>
                                <th scope="col">Role</th>
                                <th scope="col">Expires</th>
                                <th scope="col">Status</th>
                            </tr>
                        </thead>
                        <tbody>
                            {invitations.data.items.map((invitation) => (
                                <tr key={invitation.id}>
                                    <th scope="row">
                                        <span className="ledger__free">{invitation.email}</span>
                                        <span className="ledger__under">
                                            {invitation.invitedBy === null
                                                ? 'Invited by someone no longer in Grant'
                                                : `Invited by ${invitation.invitedBy}`}
                                        </span>
                                    </th>
                                    <td data-label="Role">{roleWords(invitation.role)}</td>
                                    <td data-label="Expires">{when(invitation.expiresAt)}</td>
                                    <td data-label="Status">
                                        <Stamp
                                            tone={invitation.usable ? 'quiet' : 'wait'}
                                            glyph={invitation.usable ? 'queue' : 'block'}
                                        >
                                            {invitation.usable ? 'Open' : 'Link does not work'}
                                        </Stamp>
                                        {!invitation.usable && (
                                            <span className="ledger__under">
                                                Whoever sent it may no longer give this role.
                                            </span>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>

            <section className="space-y-4">
                <h2 className="h">Members</h2>
                {members.isPending && <p>Loading members…</p>}
                <ErrorNote error={members.error}>
                    <button type="button" className="underline" onClick={() => void members.refetch()}>
                        Try again
                    </button>
                </ErrorNote>
                {members.data?.items.length === 0 && <p className="help">No members yet.</p>}
                {members.data && members.data.items.length > 0 && (
                    <table className="ledger">
                        <thead>
                            <tr>
                                <th scope="col">Member</th>
                                <th scope="col">Email</th>
                                <th scope="col">Role</th>
                            </tr>
                        </thead>
                        <tbody>
                            {members.data.items.map((member) => (
                                <tr key={member.id}>
                                    <th scope="row">
                                        <span className="ledger__free">{member.name}</span>
                                    </th>
                                    <td data-label="Email">
                                        <span className="ledger__free">{member.email}</span>
                                    </td>
                                    <td data-label="Role">{roleWords(member.role)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>
        </div>
    )
}
