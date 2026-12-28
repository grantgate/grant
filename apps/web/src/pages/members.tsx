// SPDX-License-Identifier: Apache-2.0
// The people of an organization (12 §11.2, §12.3): owners and admins read its members, create an
// invitation link for an email address that is shown once, read open invitations and withdraw them. Nobody
// else opens this page.

import { Button, Stamp, WarnIcon } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, apiFor, type InvitationView, type MemberView, ORG_ROLES, type OrgRole } from '../api.ts'
import { Dialog } from '../dialog.tsx'
import { currentLocale, i18n } from '../i18n.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError, useAskAgainWhenRefused } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { Labelled } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { type Found, Problems } from './problems.tsx'

const MANAGE = 'org.manage'
const ROLE_KEY = {
    owner: 'people.roleOwner',
    admin: 'people.roleAdmin',
    member: 'people.roleMember'
} as const satisfies Record<OrgRole, string>
const ROLES: readonly OrgRole[] = ORG_ROLES
const FIELDS = ['/email', '/role']

interface Issue {
    pointer?: string
    code?: string
    message?: string
}

const issuesOf = (error: unknown): Issue[] =>
    error instanceof ApiError && Array.isArray(error.body.errors) ? (error.body.errors as Issue[]) : []

const toFound = (issues: readonly Issue[]): Found[] => {
    const t = i18n.getFixedT(null, 'operate')

    return issues.map((issue, at) => ({
        code: issue.code ?? `invalid-${at}`,
        severity: 'error',
        message: issue.message ?? t('people.checkThisValue')
    }))
}

const foundAt = (error: unknown, pointer: string) =>
    toFound(issuesOf(error).filter((issue) => (issue.pointer ?? '') === pointer))

const roleName = (part: string) => {
    const t = i18n.getFixedT(null, 'operate')

    return Object.hasOwn(ROLE_KEY, part) ? t(ROLE_KEY[part as OrgRole]) : part
}

/** The parts of a stored role, as its several names are written. */
export const roleParts = (role: string) =>
    role
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)

/** The role as people read it: one or several stored names, and anything unknown as it was stored. */
export const roleWords = (role: string) => roleParts(role).map(roleName).join(', ')

const when = (iso: string) =>
    new Intl.DateTimeFormat(currentLocale() === 'th' ? 'th-TH-u-ca-gregory' : 'en-GB').format(new Date(iso))

const isOwner = (members: readonly MemberView[] | undefined, viewer: string) =>
    members?.some(({ userId, role }) => userId === viewer && roleParts(role).includes('owner')) ?? false

export function Members() {
    const { t } = useTranslation('operate')

    return (
        <OrgGate
            title={t('people.membersTitle')}
            permission={MANAGE}
            wide
            denied={<p>{t('people.membersDenied')}</p>}
        >
            {(me, organization) => (
                <MemberList organization={organization} canManage={me.permissions.includes(MANAGE)} />
            )}
        </OrgGate>
    )
}

function MemberList({ organization, canManage }: { organization: PinnedOrganization; canManage: boolean }) {
    const { t } = useTranslation('operate')
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const focusNext = useFocusNext()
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
    const [pending, setPending] = useState(0)
    const [confirming, setConfirming] = useState(false)
    const [created, setCreated] = useState<{ id: string; link: string; email: string } | null>(null)
    const [failedInvite, setFailedInvite] = useState<{
        error: unknown
        email: string
        role: OrgRole
    } | null>(null)
    const [failedWithdraw, setFailedWithdraw] = useState<unknown>(null)
    const [withdrawing, setWithdrawing] = useState<InvitationView | null>(null)
    const [copied, setCopied] = useState(false)
    const [copyError, setCopyError] = useState<'people.cannotCopyHttps' | 'people.cannotCopyLink' | null>(
        null
    )
    const invitationsSection = useRef<HTMLElement>(null)
    const invitationsHeading = useRef<HTMLHeadingElement>(null)
    const createdRef = useRef(created)
    const stoppedRef = useRef(stopped)
    const canManageRef = useRef(canManage)
    const pendingRef = useRef(0)
    const confirmingRef = useRef(false)
    const wasStopped = useRef(stopped)
    const epoch = useRef(0)
    const busy = pending > 0

    createdRef.current = created

    if (stopped && !wasStopped.current) epoch.current += 1
    wasStopped.current = stopped
    stoppedRef.current = stopped
    canManageRef.current = canManage

    // The link is an answer to one invitation, not something another person or organization keeps.
    useEffect(() => {
        if (!stopped && canManage) return

        createdRef.current = null
        setCreated(null)
        setFailedWithdraw(null)
        setWithdrawing(null)
        setCopied(false)
        setCopyError(null)
        if (!confirmingRef.current) setFailedInvite(null)
    }, [stopped, canManage])

    // A successful fresh list is authoritative: a link no longer open must not be handed out.
    useEffect(() => {
        if (!createdRef.current || !invitations.isSuccess || invitations.isFetching) return
        if (invitations.data.items.some((item) => item.id === createdRef.current?.id)) return
        createdRef.current = null
        setCreated(null)
        setCopied(false)
        setCopyError(null)
    }, [invitations.data, invitations.isSuccess, invitations.isFetching])

    const roleLoading = members.isPending || members.isFetching
    const offered =
        !members.isError && isOwner(members.data?.items, organization.viewer)
            ? ROLES
            : ROLES.filter((each) => each !== 'owner')
    const chosen = offered.some((each) => each === role) ? role : 'member'

    function beginWork() {
        pendingRef.current += 1
        setPending((count) => count + 1)
    }

    function finishWork() {
        pendingRef.current -= 1
        setPending((count) => count - 1)
    }

    async function sendInvite(to: string, as: OrgRole) {
        if (
            stoppedRef.current ||
            !canManageRef.current ||
            createdRef.current ||
            pendingRef.current > 0 ||
            confirmingRef.current
        )
            return

        const at = epoch.current

        beginWork()
        setFailedInvite(null)
        setCopyError(null)

        try {
            const made = await client.invite({ email: to, role: as })

            if (stoppedRef.current || !canManageRef.current || epoch.current !== at) return
            createdRef.current = {
                id: made.invitation.id,
                link: made.link,
                email: made.invitation.email
            }
            setCreated(createdRef.current)
            setCopied(false)
            setEmail('')
            setRole('member')
        } catch (caught) {
            if (stoppedRef.current || !canManageRef.current || epoch.current !== at) return
            askAgain(caught)
            if (caught instanceof ApiError && caught.code === 'auth.forbidden') {
                void queryClient.invalidateQueries({ queryKey: ['members', org, viewer] })
            }
            setFailedInvite({ error: caught, email: to, role: as })
        } finally {
            void queryClient.invalidateQueries({ queryKey: ['invitations', org, viewer] })
            finishWork()
        }
    }

    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (busy || confirming || stopped || !canManage || roleLoading) return

        void sendInvite(email.trim(), chosen)
    }

    async function copyLink(link: string) {
        const stillShown = () =>
            !stoppedRef.current && canManageRef.current && createdRef.current?.link === link

        if (!navigator.clipboard) {
            if (!stillShown()) return
            setCopied(false)
            setCopyError('people.cannotCopyHttps')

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
            setCopyError('people.cannotCopyLink')
        }
    }

    async function remove(invitation: InvitationView) {
        if (stoppedRef.current || !canManageRef.current || pendingRef.current > 0 || confirmingRef.current)
            return

        const key = ['invitations', org, viewer] as const
        const row = invitations.data?.items.findIndex((each) => each.id === invitation.id) ?? -1
        const atEpoch = epoch.current
        const refocus = () => {
            focusNext(() => {
                const buttons = [
                    ...(invitationsSection.current?.querySelectorAll<HTMLButtonElement>('tbody button') ?? [])
                ]

                return buttons[Math.min(Math.max(row, 0), buttons.length - 1)] ?? invitationsHeading.current
            })
        }

        beginWork()
        setFailedWithdraw(null)

        try {
            await client.withdrawInvitation(invitation.id)
            if (stoppedRef.current || !canManageRef.current || epoch.current !== atEpoch) return
            await queryClient.cancelQueries({ queryKey: key })
            if (stoppedRef.current || !canManageRef.current || epoch.current !== atEpoch) return
            queryClient.setQueryData<{ items: InvitationView[] }>(key, (list) =>
                list ? { items: list.items.filter((each) => each.id !== invitation.id) } : list
            )
            if (createdRef.current?.id === invitation.id) {
                createdRef.current = null
                setCreated(null)
                setCopied(false)
                setCopyError(null)
            }
            setWithdrawing(null)
            refocus()
        } catch (caught) {
            askAgain(caught)
            if (stoppedRef.current || !canManageRef.current || epoch.current !== atEpoch) return
            setFailedWithdraw(caught)
            if (
                caught instanceof ApiError &&
                caught.code === 'not_found' &&
                createdRef.current?.id === invitation.id
            ) {
                createdRef.current = null
                setCreated(null)
                setCopied(false)
                setCopyError(null)
            }
            setWithdrawing(null)
            refocus()
        } finally {
            finishWork()
            void queryClient.invalidateQueries({ queryKey: key })
        }
    }

    const confirmInvite = failedInvite
        ? {
              userId: organization.viewer,
              disabled: busy || stopped || !canManage,
              begin: () => {
                  const asked = failedInvite
                  const at = epoch.current
                  if (stoppedRef.current || !canManageRef.current || pendingRef.current > 0) return () => {}

                  confirmingRef.current = true
                  setConfirming(true)

                  return (confirmed: boolean) => {
                      confirmingRef.current = false
                      setConfirming(false)
                      if (stoppedRef.current || !canManageRef.current || epoch.current !== at) {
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
            <p className="lede">{t('people.membersLede')}</p>

            {created && !stopped && (
                <div role="status" className="note note--care">
                    <WarnIcon />
                    <div className="note__body">
                        <p className="note__title">{t('people.copyLinkTitle', { email: created.email })}</p>
                        <code className="break-all">{created.link}</code>
                        <div className="note__actions">
                            <Button onClick={() => void copyLink(created.link)}>
                                {copied ? t('people.copied') : t('people.copy')}
                            </Button>
                            <Button
                                onClick={() => {
                                    createdRef.current = null
                                    setCreated(null)
                                    setCopied(false)
                                    setCopyError(null)
                                }}
                            >
                                {t('people.done')}
                            </Button>
                        </div>
                    </div>
                </div>
            )}
            <ErrorNote error={copyError ? new Error(t(copyError)) : null} />

            <form className="form" onSubmit={submit} noValidate>
                <h2 className="h">{t('people.newInvitation')}</h2>
                <p className="help">{t('people.newInvitationHelp')}</p>
                {created && <p className="help">{t('people.copyThenDone')}</p>}
                <Labelled
                    label={t('people.email')}
                    help={t('people.emailHelp')}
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
                            disabled={busy || confirming || stopped || !canManage || !!created}
                            onChange={(event) => {
                                setEmail(event.target.value)
                                setFailedInvite(null)
                            }}
                        />
                    )}
                </Labelled>
                <Labelled label={t('people.role')} found={foundAt(failedInvite?.error, '/role')}>
                    {(tied) => (
                        <select
                            {...tied}
                            className="input"
                            value={chosen}
                            disabled={busy || confirming || stopped || !canManage || !!created || roleLoading}
                            onChange={(event) => {
                                setRole(event.target.value as OrgRole)
                                setFailedInvite(null)
                            }}
                        >
                            {offered.map((each) => (
                                <option key={each} value={each}>
                                    {roleName(each)}
                                </option>
                            ))}
                        </select>
                    )}
                </Labelled>
                {roleLoading && <p className="help">{t('people.readingRole')}</p>}
                {members.isError && <p className="help">{t('people.ownerNotOffered')}</p>}
                <p className="help">{t('people.invitePasskey')}</p>
                {failedInvite &&
                    (fieldsOnly ? (
                        <p role="alert" className="fault" hidden={stopped}>
                            {t('people.checkFields')}
                        </p>
                    ) : (
                        <div hidden={stopped}>
                            <ErrorNote error={failedInvite.error} confirm={confirmInvite} />
                        </div>
                    ))}
                {otherIssues.length > 0 && <Problems found={otherIssues} />}
                <Button
                    type="submit"
                    variant="main"
                    disabled={busy || confirming || stopped || !canManage || !!created || roleLoading}
                >
                    {t('people.createInvitationLink')}
                </Button>
            </form>

            <section ref={invitationsSection} className="space-y-4">
                <h2 ref={invitationsHeading} tabIndex={-1} className="h">
                    {t('people.openInvitations')}
                </h2>
                {invitations.isPending && <p>{t('people.loadingInvitations')}</p>}
                <ErrorNote error={invitations.error}>
                    <button type="button" className="underline" onClick={() => void invitations.refetch()}>
                        {t('people.tryAgain')}
                    </button>
                </ErrorNote>
                {invitations.data?.items.length === 0 && <p className="help">{t('people.noInvitations')}</p>}
                {invitations.data && invitations.data.items.length > 0 && (
                    <table className="ledger">
                        <thead>
                            <tr>
                                <th scope="col">{t('people.invitationColumn')}</th>
                                <th scope="col">{t('people.role')}</th>
                                <th scope="col">{t('people.expires')}</th>
                                <th scope="col">{t('people.statusColumn')}</th>
                                <th scope="col">
                                    <span className="sr">{t('people.withdrawAction')}</span>
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {invitations.data.items.map((invitation) => (
                                <tr key={invitation.id}>
                                    <th scope="row">
                                        <span className="ledger__free">{invitation.email}</span>
                                        <span className="ledger__under">
                                            {invitation.invitedBy === null
                                                ? t('people.invitedByGone')
                                                : t('people.invitedBy', { name: invitation.invitedBy })}
                                        </span>
                                    </th>
                                    <td data-label={t('people.role')}>{roleWords(invitation.role)}</td>
                                    <td data-label={t('people.expires')}>{when(invitation.expiresAt)}</td>
                                    <td data-label={t('people.statusColumn')}>
                                        <Stamp
                                            tone={invitation.usable ? 'quiet' : 'wait'}
                                            glyph={invitation.usable ? 'queue' : 'block'}
                                        >
                                            {invitation.usable
                                                ? t('people.open')
                                                : t('people.linkDoesNotWork')}
                                        </Stamp>
                                        {!invitation.usable && (
                                            <span className="ledger__under">{t('people.senderNoRole')}</span>
                                        )}
                                    </td>
                                    <td className="ledger__end">
                                        <Button
                                            variant="danger"
                                            size="s"
                                            disabled={busy || confirming || stopped || !canManage}
                                            onClick={() => setWithdrawing(invitation)}
                                        >
                                            {t('people.withdrawAction')}{' '}
                                            <span className="sr">{invitation.email}</span>
                                        </Button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
                <ErrorNote error={stopped ? null : failedWithdraw} />
            </section>

            <section className="space-y-4">
                <h2 className="h">{t('people.membersHeading')}</h2>
                {members.isPending && <p>{t('people.loadingMembers')}</p>}
                <ErrorNote error={members.error}>
                    <button type="button" className="underline" onClick={() => void members.refetch()}>
                        {t('people.tryAgain')}
                    </button>
                </ErrorNote>
                {members.data?.items.length === 0 && <p className="help">{t('people.noMembers')}</p>}
                {members.data && members.data.items.length > 0 && (
                    <table className="ledger">
                        <thead>
                            <tr>
                                <th scope="col">{t('people.memberColumn')}</th>
                                <th scope="col">{t('people.emailColumn')}</th>
                                <th scope="col">{t('people.role')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {members.data.items.map((member) => (
                                <tr key={member.id}>
                                    <th scope="row">
                                        <span className="ledger__free">{member.name}</span>
                                    </th>
                                    <td data-label={t('people.emailColumn')}>
                                        <span className="ledger__free">{member.email}</span>
                                    </td>
                                    <td data-label={t('people.role')}>{roleWords(member.role)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>

            {withdrawing && (
                <Dialog
                    title={t('people.withdrawInvitation')}
                    onClose={() => setWithdrawing(null)}
                    actions={
                        <>
                            <Button disabled={busy || confirming} onClick={() => setWithdrawing(null)}>
                                {t('people.cancel')}
                            </Button>
                            <Button
                                variant="danger-main"
                                disabled={busy || confirming}
                                onClick={() => void remove(withdrawing)}
                            >
                                {t('people.withdraw')}
                            </Button>
                        </>
                    }
                >
                    <p>{t('people.withdrawQuestion', { email: withdrawing.email })}</p>
                    <p className="soft">{t('people.withdrawDetail')}</p>
                </Dialog>
            )}
        </div>
    )
}
