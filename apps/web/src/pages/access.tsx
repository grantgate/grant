// SPDX-License-Identifier: Apache-2.0
// Who holds which roles in a project (12 §12.3): project admins and the organization's owners and admins give
// roles, for good or until a date at most 30 days away, change them and take them back.

import { PROJECT_ROLES, type ProjectRole } from '@grantgate/config-model'
import { Button, Note } from '@grantgate/ui'
import type { Joined, Words } from '@grantgate/words'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { Fragment, type ReactNode, useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ROLES } from '../action-sentence.ts'
import {
    ApiError,
    apiFor,
    type Me,
    type MemberView,
    type ProjectAccessGrant,
    type ProjectAccessPerson,
    type ProjectAccessView
} from '../api.ts'
import { rolesNode } from '../audit-words.tsx'
import { Dialog } from '../dialog.tsx'
import { HelpButton } from '../help-button.tsx'
import { currentLocale } from '../i18n.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError, useAskAgainWhenRefused } from '../org-gate.tsx'
import { PROJECT_ACCESS, useProjectPermissions } from '../project-access.ts'
import { Finding } from '../said.tsx'
import { type Confirmation, ErrorNote, useShown } from '../ui.tsx'
import { Labelled } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'

/** As the server refuses an end past this (12 §14.4): 30 days, less a minute for a clock ahead. */
const MAX_END = 30 * 24 * 60 * 60 * 1000 - 60_000

const DESCRIPTION_KEYS = {
    project_admin: 'access.roleDescription.project_admin',
    builder: 'access.roleDescription.builder',
    deployer: 'access.roleDescription.deployer',
    approver: 'access.roleDescription.approver',
    viewer: 'access.roleDescription.viewer'
} as const satisfies Record<ProjectRole, string>

/** A moment with its day and time in the reader's zone: a role that ends at 09:00 is gone that morning. */
const whenText = (iso: string) =>
    new Intl.DateTimeFormat(currentLocale() === 'th' ? 'th-TH-u-ca-gregory' : 'en-GB', {
        dateStyle: 'medium',
        timeStyle: 'short'
    }).format(new Date(iso))

/** What a `datetime-local` control holds, as the instant it names where the reader is. */
const instant = (local: string) => new Date(local).toISOString()

const localValue = (at: number) => {
    const date = new Date(at)

    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

/** The same as a control holds it, to the minute. */
const localTime = (iso: string) => localValue(Date.parse(iso))

interface Write {
    userId: string
    roles: ProjectRole[]
    expiresAt: string | null
}

const listKey = (organization: PinnedOrganization, project: string) =>
    ['project-access-list', organization.id, organization.viewer, project] as const

const rowOf = (grant: ProjectAccessGrant): ProjectAccessView => ({
    userId: grant.userId,
    name: grant.name,
    email: grant.email,
    roles: grant.roles,
    expiresAt: grant.expiresAt,
    grantedBy: grant.grantedBy,
    grantedByName: grant.grantedByName,
    grantedAt: grant.grantedAt
})

const withRow = (rows: ProjectAccessView[] | undefined, row: ProjectAccessView) => {
    const found = rows ?? []
    if (!found.some((each) => each.userId === row.userId)) return [...found, row]

    return found.map((each) => (each.userId === row.userId ? row : each))
}

function PersonName({ row }: { row: ProjectAccessView }) {
    const { t } = useTranslation('operate')

    return row.name || row.email ? (
        <>{row.name || row.email}</>
    ) : (
        <>
            <span className="soft">{t('access.gonePerson')}</span> <code>{row.userId}</code>
        </>
    )
}

/** What is said when the person is about to lose the Project admin role they hold. */
function adminWarning(
    row: ProjectAccessView,
    nextRoles: readonly ProjectRole[],
    viewer: string,
    otherAdmin: boolean,
    keepsThroughOrg: boolean,
    t: TFunction<'operate'>
): ReactNode {
    if (!row.roles.includes('project_admin') || nextRoles.includes('project_admin')) return null
    if (row.userId === viewer) {
        if (keepsThroughOrg) return <Note tone="care" title={t('access.keepThroughOrg')} />
        if (!otherAdmin) return <Note tone="care" title={t('access.selfOnlyAdminWarning')} />

        return <Note tone="care" title={t('access.selfWarning')} />
    }
    if (!otherAdmin) return <Note tone="care" title={t('access.onlyAdminWarning')} />

    return null
}

export function ProjectAccess() {
    const { t } = useTranslation('operate')

    return (
        <OrgGate title={t('access.title')} ownHeading wide>
            {(me, organization) => <AccessPage me={me} organization={organization} />}
        </OrgGate>
    )
}

function AccessPage({ me, organization }: { me: Me; organization: PinnedOrganization }) {
    const { t } = useTranslation('operate')
    const { project } = useParams({ strict: false }) as { project: string }
    const access = useProjectPermissions(project, organization)
    const allowed = access.permissions?.includes('project.access.manage') === true

    return (
        <div className="space-y-4" data-help="access.roles">
            <div className="helphead">
                <h1 className="title">{t('access.title')}</h1>
                <HelpButton topic="access.roles" name={t('access.title')} />
            </div>
            {access.state === 'loading' ? (
                access.waiting ? (
                    <p className="soft" role="status">
                        {t('access.offline')}
                    </p>
                ) : (
                    <p>{t('access.loadingAccess')}</p>
                )
            ) : access.state === 'failed' ? (
                <ErrorNote error={access.error}>
                    {access.again && (
                        <Button
                            busy={access.again.asking}
                            disabled={access.again.stopped}
                            onClick={access.again.ask}
                        >
                            {access.again.asking ? t('access.checking') : t('access.retry')}
                        </Button>
                    )}
                </ErrorNote>
            ) : access.state === 'refused' &&
              !(access.error instanceof ApiError && access.error.code === 'auth.forbidden') ? (
                <ErrorNote error={access.error} />
            ) : !allowed ? (
                <Note tone="error" title={t('access.denied')}>
                    <p>{t('access.deniedHelp')}</p>
                </Note>
            ) : (
                <AccessList project={project} me={me} organization={organization} />
            )}
        </div>
    )
}

function AccessList({
    project,
    me,
    organization
}: {
    project: string
    me: Me
    organization: PinnedOrganization
}) {
    const { t } = useTranslation('operate')
    const { t: auditT } = useTranslation('audit')
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const focusNext = useFocusNext()
    const key = listKey(organization, project)
    const client = apiFor(organization.id, organization.viewer)
    const { stopped, viewer } = organization
    const canListMembers = me.permissions.includes('org.manage')
    const keepsThroughOrg = me.permissions.includes('project.access.manage')
    const stoppedRef = useRef(stopped)
    stoppedRef.current = stopped

    const rows = useQuery({
        queryKey: key,
        queryFn: () => client.projectAccess(project),
        enabled: !stopped
    })
    const members = useQuery({
        queryKey: ['members', organization.id, viewer],
        queryFn: () => client.members(),
        enabled: canListMembers && !stopped,
        retry: false
    })
    useAskAgainOnError(rows.error)
    useAskAgainOnError(members.error)

    const [adding, setAdding] = useState(false)
    const [changing, setChanging] = useState<ProjectAccessView | null>(null)
    const [removing, setRemoving] = useState<ProjectAccessView | null>(null)
    const [failed, setFailed] = useState<unknown>(null)
    const [busy, setBusy] = useState(false)
    const [confirming, setConfirming] = useState(false)
    const busyRef = useRef(false)
    const failedRequest = useRef<{ write: Write; kind: 'add' | 'change' } | null>(null)
    /** Who was refused in the open dialog, as they were given roles meanwhile: their row is where to go on. */
    const refused = useRef<string | null>(null)
    const tbody = useRef<HTMLTableSectionElement>(null)
    const addButton = useRef<HTMLButtonElement>(null)

    const held = rows.data ?? []
    const heldKnown = rows.data !== undefined
    const others = (members.data?.items ?? []).filter(
        (each) => !held.some((row) => row.userId === each.userId)
    )
    const nobody = canListMembers && members.isSuccess && members.data.items.length === 0
    const noOthers = canListMembers && members.isSuccess && others.length === 0
    const byEmail = !canListMembers || members.isError

    function clearFailure() {
        setFailed(null)
        failedRequest.current = null
    }

    function openAdd() {
        clearFailure()
        refused.current = null
        setAdding(true)
    }

    function openChange(row: ProjectAccessView) {
        clearFailure()
        setChanging(row)
    }

    function openRemove(row: ProjectAccessView) {
        clearFailure()
        setRemoving(row)
    }

    const focusRow = (userId: string) =>
        focusNext(() => {
            const buttons = [
                ...(tbody.current?.querySelectorAll<HTMLButtonElement>('button[data-access-user]') ?? [])
            ]

            return (
                buttons.find((button) => button.dataset.accessUser === userId) ??
                addButton.current ??
                document.querySelector<HTMLElement>('main#main')
            )
        })

    const focusMain = () => focusNext(() => document.querySelector<HTMLElement>('main#main'))

    async function save(write: Write, kind: 'add' | 'change') {
        if (busyRef.current || stoppedRef.current) return

        busyRef.current = true
        setBusy(true)
        setFailed(null)
        failedRequest.current = { write, kind }

        try {
            const grant = await client.setProjectAccess(
                project,
                write.userId,
                write.roles,
                write.expiresAt,
                // Someone added was not among the holders: what another gave them since must not be lost.
                kind === 'add'
            )

            if (stoppedRef.current) return
            failedRequest.current = null
            const before = held.find((each) => each.userId === write.userId)
            const loses =
                write.userId === viewer &&
                !keepsThroughOrg &&
                before?.roles.includes('project_admin') === true &&
                !write.roles.includes('project_admin')
            queryClient.setQueryData<ProjectAccessView[]>(key, (list) => withRow(list, rowOf(grant)))
            setAdding(false)
            setChanging(null)
            void queryClient.invalidateQueries({ queryKey: [PROJECT_ACCESS] })
            void queryClient.invalidateQueries({ queryKey: key })
            if (loses) focusMain()
            else focusRow(write.userId)
        } catch (caught) {
            if (stoppedRef.current) return
            askAgain(caught)
            setFailed(caught)
            if (givenMeanwhile(caught)) {
                refused.current = write.userId
                void queryClient.invalidateQueries({ queryKey: key })
            }
        } finally {
            busyRef.current = false
            setBusy(false)
        }
    }

    async function remove(row: ProjectAccessView) {
        if (busyRef.current || stoppedRef.current) return

        busyRef.current = true
        setBusy(true)
        setFailed(null)
        const at = held.findIndex((each) => each.userId === row.userId)

        try {
            await client.revokeProjectAccess(project, row.userId)

            if (stoppedRef.current) return
            queryClient.setQueryData<ProjectAccessView[]>(key, (list) =>
                list?.filter((each) => each.userId !== row.userId)
            )
            setRemoving(null)
            void queryClient.invalidateQueries({ queryKey: [PROJECT_ACCESS] })
            void queryClient.invalidateQueries({ queryKey: key })
            if (row.userId === viewer && !keepsThroughOrg && row.roles.includes('project_admin')) {
                focusMain()
            } else {
                focusNext(() => {
                    const buttons = [
                        ...(tbody.current?.querySelectorAll<HTMLButtonElement>('button[data-access-user]') ??
                            [])
                    ]

                    return (
                        buttons[Math.min(Math.max(at, 0), buttons.length - 1)] ??
                        addButton.current ??
                        document.querySelector<HTMLElement>('main#main')
                    )
                })
            }
        } catch (caught) {
            if (stoppedRef.current) return
            askAgain(caught)
            setFailed(caught)
            if (caught instanceof ApiError && caught.code === 'not_found') {
                void queryClient.invalidateQueries({ queryKey: key })
            }
        } finally {
            busyRef.current = false
            setBusy(false)
        }
    }

    const confirmSave: Confirmation | undefined =
        failed && failedRequest.current
            ? {
                  userId: viewer,
                  disabled: busy || confirming || stopped,
                  begin: () => {
                      const asked = failedRequest.current
                      setConfirming(true)

                      return (confirmed: boolean) => {
                          setConfirming(false)
                          if (!confirmed || !asked) return
                          void save(asked.write, asked.kind)
                      }
                  }
              }
            : undefined

    const closeAdd = () => {
        if (busyRef.current || confirming) return
        // What opened the dialog is gone once everyone holds roles.
        if (refused.current) focusRow(refused.current)
        else if (noOthers) focusMain()
        setAdding(false)
        clearFailure()
    }
    const closeChange = () => {
        if (busyRef.current || confirming) return
        setChanging(null)
        clearFailure()
    }
    const closeRemove = () => {
        if (busyRef.current || confirming) return
        setRemoving(null)
        clearFailure()
    }

    return (
        <>
            <p className="lede">{t('access.lede')}</p>
            <p className="soft">{t('access.implicit')}</p>
            <p className="soft">{t('access.changesApply')}</p>
            <div className="flex flex-wrap items-center gap-3">
                {noOthers ? (
                    <p className="soft">{t(nobody ? 'access.noMembers' : 'access.everyoneHasRoles')}</p>
                ) : (
                    <Button
                        ref={addButton}
                        variant="main"
                        disabled={stopped || busy || !heldKnown || (canListMembers && members.isPending)}
                        onClick={openAdd}
                    >
                        {t('access.addPeople')}
                    </Button>
                )}
                {canListMembers && members.isPending && <p className="help">{t('access.membersLoading')}</p>}
            </div>
            {canListMembers && members.isError && (
                <ErrorNote error={members.error}>
                    <button type="button" className="underline" onClick={() => void members.refetch()}>
                        {t('access.retry')}
                    </button>
                </ErrorNote>
            )}
            {rows.isPending && rows.isPaused && (
                <p className="soft" role="status">
                    {t('access.offline')}
                </p>
            )}
            {rows.isPending && !rows.isPaused && <p>{t('access.loading')}</p>}
            <ErrorNote error={rows.error}>
                <Button busy={rows.isFetching} disabled={stopped} onClick={() => void rows.refetch()}>
                    {rows.isFetching ? t('access.checking') : t('access.retry')}
                </Button>
            </ErrorNote>
            {rows.data && rows.data.length === 0 && <p className="soft">{t('access.empty')}</p>}
            {rows.data && rows.data.length > 0 && (
                <table className="ledger">
                    <thead>
                        <tr>
                            <th scope="col">{t('access.person')}</th>
                            <th scope="col">{t('access.roles')}</th>
                            <th scope="col">{t('access.until')}</th>
                            <th scope="col">{t('access.givenBy')}</th>
                            <th scope="col">{t('access.since')}</th>
                            <th scope="col">
                                <span className="sr">{t('access.actions')}</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody ref={tbody}>
                        {rows.data.map((row) => (
                            <tr key={row.userId}>
                                <th scope="row">
                                    <span className="ledger__free">
                                        <PersonName row={row} />
                                        {row.userId === viewer && (
                                            <span className="soft"> ({t('access.self')})</span>
                                        )}
                                    </span>
                                    {row.name && row.email && (
                                        <span className="ledger__under">{row.email}</span>
                                    )}
                                </th>
                                <td data-label={t('access.roles')}>{rolesNode(row.roles, auditT)}</td>
                                <td data-label={t('access.until')}>
                                    {row.expiresAt ? whenText(row.expiresAt) : t('access.noEnd')}
                                </td>
                                <td data-label={t('access.givenBy')}>
                                    {row.grantedByName ? (
                                        row.grantedByName
                                    ) : row.grantedBy ? (
                                        <>
                                            <span className="soft">{t('access.gonePerson')}</span>{' '}
                                            <code>{row.grantedBy}</code>
                                        </>
                                    ) : (
                                        t('access.unknownGrantor')
                                    )}
                                </td>
                                <td data-label={t('access.since')}>{whenText(row.grantedAt)}</td>
                                <td className="ledger__end" data-label={t('access.actions')}>
                                    <span className="flex flex-wrap justify-end gap-2">
                                        <Button
                                            size="s"
                                            data-access-user={row.userId}
                                            disabled={stopped || busy}
                                            onClick={() => openChange(row)}
                                        >
                                            {t('access.change')}{' '}
                                            <span className="sr">{row.name || row.email || row.userId}</span>
                                        </Button>
                                        <Button
                                            size="s"
                                            variant="danger"
                                            disabled={stopped || busy}
                                            onClick={() => openRemove(row)}
                                        >
                                            {t('access.remove')}{' '}
                                            <span className="sr">{row.name || row.email || row.userId}</span>
                                        </Button>
                                    </span>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {adding && (
                <AddDialog
                    members={members.data?.items ?? []}
                    nobody={nobody}
                    holders={held}
                    byEmail={byEmail}
                    byEmailHelp={canListMembers ? t('access.membersFailed') : t('access.membersUnavailable')}
                    membersLoading={canListMembers && members.isPending}
                    lookup={(email) => client.findProjectPerson(project, email)}
                    failed={failed}
                    confirm={confirmSave}
                    busy={busy || confirming}
                    stopped={stopped}
                    askAgain={askAgain}
                    onClose={closeAdd}
                    onEdit={clearFailure}
                    onSave={(write) => void save(write, 'add')}
                />
            )}
            {changing && (
                <ChangeDialog
                    row={changing}
                    name={<PersonName row={changing} />}
                    viewer={viewer}
                    otherAdmin={held.some(
                        (each) => each.userId !== changing.userId && each.roles.includes('project_admin')
                    )}
                    keepsThroughOrg={keepsThroughOrg}
                    failed={failed}
                    confirm={confirmSave}
                    busy={busy || confirming}
                    stopped={stopped}
                    onClose={closeChange}
                    onEdit={clearFailure}
                    onSave={(write) => void save(write, 'change')}
                />
            )}
            {removing && (
                <RemoveDialog
                    row={removing}
                    name={<PersonName row={removing} />}
                    viewer={viewer}
                    otherAdmin={held.some(
                        (each) => each.userId !== removing.userId && each.roles.includes('project_admin')
                    )}
                    keepsThroughOrg={keepsThroughOrg}
                    failed={failed}
                    busy={busy || confirming}
                    stopped={stopped}
                    onClose={closeRemove}
                    onConfirm={() => void remove(removing)}
                />
            )}
        </>
    )
}

function RoleChoices({
    roles,
    onChange,
    disabled
}: {
    roles: readonly ProjectRole[]
    onChange: (roles: ProjectRole[]) => void
    disabled?: boolean
}) {
    const { t } = useTranslation('operate')

    return (
        <fieldset className="control" disabled={disabled}>
            <legend className="label">{t('access.rolesLabel')}</legend>
            {PROJECT_ROLES.map((role) => (
                <label key={role} className="check">
                    <input
                        type="checkbox"
                        checked={roles.includes(role)}
                        onChange={(event) => {
                            const next = event.target.checked
                                ? [...roles, role]
                                : roles.filter((each) => each !== role)
                            onChange(PROJECT_ROLES.filter((each) => next.includes(each)))
                        }}
                    />
                    <span>
                        {ROLES[role]}
                        <span className="help block">{t(DESCRIPTION_KEYS[role])}</span>
                    </span>
                </label>
            ))}
        </fieldset>
    )
}

function EndChoice({
    noEnd,
    end,
    onNoEnd,
    onEnd,
    error,
    disabled
}: {
    noEnd: boolean
    end: string
    onNoEnd: (value: boolean) => void
    onEnd: (value: string) => void
    error?: string
    disabled?: boolean
}) {
    const { t } = useTranslation('operate')
    const id = useId()
    const help = `${id}-help`
    const fault = `${id}-fault`
    const now = Date.now()

    return (
        <fieldset className="control" disabled={disabled}>
            <legend className="label">{t('access.endsLabel')}</legend>
            <label className="check">
                <input type="checkbox" checked={noEnd} onChange={(event) => onNoEnd(event.target.checked)} />
                {t('access.noEndChoice')}
            </label>
            {!noEnd && (
                <>
                    <label className="label" htmlFor={id}>
                        {t('access.endsField')}
                    </label>
                    <input
                        id={id}
                        className="input"
                        type="datetime-local"
                        value={end}
                        min={localValue(now + 60_000)}
                        max={localValue(now + MAX_END)}
                        aria-invalid={error ? true : undefined}
                        aria-describedby={[help, error && fault].filter(Boolean).join(' ')}
                        onChange={(event) => onEnd(event.target.value)}
                    />
                    <p className="help" id={help}>
                        {t('access.endsHelp')}
                    </p>
                    {error && (
                        <p className="fault" id={fault}>
                            {error}
                        </p>
                    )}
                </>
            )}
        </fieldset>
    )
}

/** The refusal to give roles to someone who was given some since the list was read. */
const givenMeanwhile = (failed: unknown) => failed instanceof ApiError && failed.code === 'access.changed'

function endProblem(noEnd: boolean, end: string, t: TFunction<'operate'>) {
    if (noEnd) return undefined

    const at = new Date(end)

    if (
        end === '' ||
        Number.isNaN(at.getTime()) ||
        at.getTime() <= Date.now() ||
        at.getTime() > Date.now() + MAX_END
    ) {
        return t('access.endInvalid')
    }

    return undefined
}

function AddDialog({
    members,
    nobody,
    holders,
    byEmail,
    byEmailHelp,
    membersLoading,
    lookup,
    failed,
    confirm,
    busy,
    stopped,
    askAgain,
    onClose,
    onEdit,
    onSave
}: {
    members: readonly MemberView[]
    nobody: boolean
    holders: readonly ProjectAccessView[]
    byEmail: boolean
    byEmailHelp: string
    membersLoading: boolean
    lookup: (email: string) => Promise<ProjectAccessPerson>
    failed: unknown
    confirm: Confirmation | undefined
    busy: boolean
    stopped: boolean
    askAgain: (caught: unknown) => void
    onClose: () => void
    onEdit: () => void
    onSave: (write: Write) => void
}) {
    const { t } = useTranslation('operate')
    const shown = useShown()
    const [person, setPerson] = useState('')
    const [roles, setRoles] = useState<ProjectRole[]>([])
    const [noEnd, setNoEnd] = useState(true)
    const [end, setEnd] = useState('')
    const [email, setEmail] = useState('')
    const [found, setFound] = useState<ProjectAccessPerson | null>(null)
    const [looking, setLooking] = useState(false)
    const [lookupError, setLookupError] = useState<unknown>(null)
    const [tried, setTried] = useState(false)
    const [looked, setLooked] = useState(false)

    const offered = members.filter((each) => !holders.some((row) => row.userId === each.userId))
    // Someone who has been given roles since they were picked is not on offer any more.
    const chosen = offered.some((each) => each.userId === person) ? person : ''
    const meanwhile = givenMeanwhile(failed)
    const askedAbout = byEmail ? found : members.find((each) => each.userId === person)
    const already = found !== null && holders.some((row) => row.userId === found.userId)
    const readyForRoles = byEmail ? found !== null && !already : chosen !== ''
    const emailError = looked && byEmail && email.trim() === '' ? t('access.emailRequired') : undefined
    const emailIssues =
        lookupError instanceof ApiError && Array.isArray(lookupError.body.errors)
            ? (lookupError.body.errors as Array<{
                  pointer?: string
                  message?: string
                  words?: Words | Joined
              }>)
            : []
    const emailIssue = emailIssues.find((issue) => issue.pointer === '/email')
    const emailFault = emailIssue?.message && (
        <Finding issue={{ message: emailIssue.message, words: emailIssue.words }} />
    )
    const emailProblem = emailError ?? emailFault
    // The person refused is no longer on offer, which is not a choice this person forgot to make.
    const nobodyLeft = meanwhile && !byEmail && chosen === ''
    const personError =
        tried && !byEmail && chosen === '' && !nobodyLeft ? t('access.personRequired') : undefined
    const rolesError = tried && readyForRoles && roles.length === 0 ? t('access.rolesRequired') : undefined
    const endError = tried && readyForRoles ? endProblem(noEnd, end, t) : undefined
    const showRoles = byEmail ? found !== null && !already : true

    async function find() {
        setLooked(true)
        setLookupError(null)
        setFound(null)
        if (looking || busy || email.trim() === '') return
        // That refusal was about the last find: this one says for itself what they hold.
        if (meanwhile) onEdit()

        const asking = email.trim()
        setLooking(true)

        try {
            const person = await lookup(asking)
            if (!shown.current) return
            setFound(person)
        } catch (caught) {
            if (!shown.current) return
            askAgain(caught)
            setLookupError(caught)
        } finally {
            if (shown.current) setLooking(false)
        }
    }

    function submit() {
        setTried(true)
        if (busy || looking || membersLoading) return
        if (byEmail) {
            if (!found || already || roles.length === 0) return
            if (endProblem(noEnd, end, t) !== undefined) return
            onSave({ userId: found.userId, roles, expiresAt: noEnd ? null : instant(end) })
            return
        }
        if (chosen === '' || roles.length === 0) return
        if (endProblem(noEnd, end, t) !== undefined) return
        onSave({ userId: chosen, roles, expiresAt: noEnd ? null : instant(end) })
    }

    return (
        <Dialog
            title={t('access.addTitle')}
            onClose={onClose}
            stays={busy || looking}
            actions={
                <>
                    <Button disabled={busy} onClick={onClose}>
                        {t('access.cancel')}
                    </Button>
                    <Button
                        type="submit"
                        form="access-add"
                        variant="main"
                        disabled={
                            stopped ||
                            busy ||
                            looking ||
                            membersLoading ||
                            nobodyLeft ||
                            (!byEmail && offered.length === 0) ||
                            (byEmail && !readyForRoles)
                        }
                    >
                        {t('access.giveRoles')}
                    </Button>
                </>
            }
        >
            {meanwhile ? (
                <Note
                    tone="error"
                    title={
                        <Trans
                            i18nKey="access.givenMeanwhile"
                            ns="operate"
                            values={{
                                name: <Fragment key="name">{askedAbout?.name || askedAbout?.email}</Fragment>
                            }}
                        />
                    }
                />
            ) : (
                <ErrorNote error={failed} confirm={confirm} />
            )}
            {byEmail ? (
                <>
                    <Labelled label={t('access.email')} help={byEmailHelp} error={emailProblem}>
                        {(tied) => (
                            <input
                                {...tied}
                                className="input"
                                type="email"
                                value={email}
                                autoComplete="off"
                                disabled={stopped || busy || looking}
                                onChange={(event) => {
                                    setEmail(event.target.value)
                                    setFound(null)
                                    setLookupError(null)
                                    onEdit()
                                }}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                        event.preventDefault()
                                        void find()
                                    }
                                }}
                            />
                        )}
                    </Labelled>
                    <div>
                        <Button
                            type="button"
                            disabled={stopped || busy || looking}
                            onClick={() => void find()}
                        >
                            {looking ? t('access.lookingUp') : t('access.findPerson')}
                        </Button>
                    </div>
                    {lookupError !== null && !emailFault && <ErrorNote error={lookupError} />}
                    {found && (
                        <p role="status">
                            <span className="strong">{found.name || found.email}</span>{' '}
                            <span className="soft">{found.email}</span>
                        </p>
                    )}
                    {already && !meanwhile && <p className="help">{t('access.alreadyHolds')}</p>}
                </>
            ) : (
                <>
                    {membersLoading && <p>{t('access.membersLoading')}</p>}
                    {!membersLoading && offered.length === 0 && (
                        <p className="soft">{t(nobody ? 'access.noMembers' : 'access.everyoneHasRoles')}</p>
                    )}
                    {!membersLoading && offered.length > 0 && (
                        <Labelled label={t('access.choosePerson')} error={personError}>
                            {(tied) => (
                                <select
                                    {...tied}
                                    className="input"
                                    value={chosen}
                                    disabled={stopped || busy || membersLoading}
                                    onChange={(event) => {
                                        setPerson(event.target.value)
                                        onEdit()
                                    }}
                                >
                                    <option value="">{t('access.pickPerson')}</option>
                                    {offered.map((member) => (
                                        <option key={member.userId} value={member.userId}>
                                            {member.name || member.email}
                                        </option>
                                    ))}
                                </select>
                            )}
                        </Labelled>
                    )}
                </>
            )}
            <form
                id="access-add"
                className="form"
                onSubmit={(event) => {
                    event.preventDefault()
                    if (byEmail && !found) void find()
                    else submit()
                }}
                noValidate
            >
                {showRoles && (
                    <>
                        <RoleChoices
                            roles={roles}
                            onChange={(next) => {
                                setRoles(next)
                                onEdit()
                            }}
                            disabled={stopped || busy || looking}
                        />
                        {rolesError && <p className="fault">{rolesError}</p>}
                        <EndChoice
                            noEnd={noEnd}
                            end={end}
                            onNoEnd={(next) => {
                                setNoEnd(next)
                                onEdit()
                            }}
                            onEnd={(next) => {
                                setEnd(next)
                                onEdit()
                            }}
                            error={endError}
                            disabled={stopped || busy || looking}
                        />
                    </>
                )}
            </form>
        </Dialog>
    )
}

function ChangeDialog({
    row,
    name,
    viewer,
    otherAdmin,
    keepsThroughOrg,
    failed,
    confirm,
    busy,
    stopped,
    onClose,
    onEdit,
    onSave
}: {
    row: ProjectAccessView
    name: ReactNode
    viewer: string
    otherAdmin: boolean
    keepsThroughOrg: boolean
    failed: unknown
    confirm: Confirmation | undefined
    busy: boolean
    stopped: boolean
    onClose: () => void
    onEdit: () => void
    onSave: (write: Write) => void
}) {
    const { t } = useTranslation('operate')
    const { t: auditT } = useTranslation('audit')
    const initial = PROJECT_ROLES.filter((role) => row.roles.includes(role))
    const initialNoEnd = row.expiresAt === null
    const initialEnd = row.expiresAt ? localTime(row.expiresAt) : ''
    const [roles, setRoles] = useState<ProjectRole[]>(initial)
    const [noEnd, setNoEnd] = useState(initialNoEnd)
    const [end, setEnd] = useState(initialEnd)
    const [tried, setTried] = useState(false)

    const sameRoles = roles.length === initial.length && initial.every((role) => roles.includes(role))
    const sameEnd = noEnd ? initialNoEnd : !initialNoEnd && end === initialEnd
    const rolesChanged = !sameRoles
    const endChanged = !sameEnd
    const dirty = rolesChanged || endChanged
    const endProblemNow = endChanged ? endProblem(noEnd, end, t) : undefined
    const rolesError = tried && roles.length === 0 ? t('access.rolesRequired') : undefined
    const endError = tried ? endProblemNow : undefined
    const questionsReady =
        dirty && (!rolesChanged || roles.length > 0) && (!endChanged || endProblemNow === undefined)
    const oldEnd = row.expiresAt ? whenText(row.expiresAt) : t('access.noEnd')
    const newEnd = noEnd ? t('access.noEnd') : end ? whenText(instant(end)) : ''

    function submit() {
        setTried(true)
        if (busy || !dirty || roles.length === 0) return
        if (endProblemNow !== undefined) return

        onSave({
            userId: row.userId,
            roles,
            expiresAt: noEnd ? null : endChanged ? instant(end) : row.expiresAt
        })
    }

    return (
        <Dialog
            title={t('access.changeTitle')}
            onClose={onClose}
            stays={busy}
            actions={
                <>
                    <Button disabled={busy} onClick={onClose}>
                        {t('access.cancel')}
                    </Button>
                    <Button
                        type="submit"
                        form="access-change"
                        variant="main"
                        disabled={stopped || busy || !dirty}
                    >
                        {t('access.save')}
                    </Button>
                </>
            }
        >
            <ErrorNote error={failed} confirm={confirm} />
            {adminWarning(row, roles, viewer, otherAdmin, keepsThroughOrg, t)}
            {questionsReady &&
                (rolesChanged && endChanged ? (
                    <p>
                        <Trans
                            i18nKey="access.changeBothQuestion"
                            ns="operate"
                            values={{
                                name,
                                before: rolesNode(row.roles, auditT),
                                after: rolesNode(roles, auditT),
                                oldEnd,
                                newEnd
                            }}
                        />
                    </p>
                ) : rolesChanged ? (
                    <p>
                        <Trans
                            i18nKey="access.changeQuestion"
                            ns="operate"
                            values={{
                                name,
                                before: rolesNode(row.roles, auditT),
                                after: rolesNode(roles, auditT)
                            }}
                        />
                    </p>
                ) : (
                    <p>
                        <Trans
                            i18nKey="access.changeEndQuestion"
                            ns="operate"
                            values={{ name, before: oldEnd, after: newEnd }}
                        />
                    </p>
                ))}
            <form
                id="access-change"
                className="form"
                onSubmit={(event) => {
                    event.preventDefault()
                    submit()
                }}
                noValidate
            >
                <RoleChoices
                    roles={roles}
                    onChange={(next) => {
                        setRoles(next)
                        onEdit()
                    }}
                    disabled={stopped || busy}
                />
                {rolesError && <p className="fault">{rolesError}</p>}
                <EndChoice
                    noEnd={noEnd}
                    end={end}
                    onNoEnd={(next) => {
                        setNoEnd(next)
                        onEdit()
                    }}
                    onEnd={(next) => {
                        setEnd(next)
                        onEdit()
                    }}
                    error={endError}
                    disabled={stopped || busy}
                />
            </form>
        </Dialog>
    )
}

function RemoveDialog({
    row,
    name,
    viewer,
    otherAdmin,
    keepsThroughOrg,
    failed,
    busy,
    stopped,
    onClose,
    onConfirm
}: {
    row: ProjectAccessView
    name: ReactNode
    viewer: string
    otherAdmin: boolean
    keepsThroughOrg: boolean
    failed: unknown
    busy: boolean
    stopped: boolean
    onClose: () => void
    onConfirm: () => void
}) {
    const { t } = useTranslation('operate')
    const { t: auditT } = useTranslation('audit')

    return (
        <Dialog
            title={t('access.removeTitle')}
            onClose={onClose}
            stays={busy}
            actions={
                <>
                    <Button disabled={busy} onClick={onClose}>
                        {t('access.cancel')}
                    </Button>
                    <Button variant="danger-main" disabled={stopped || busy} onClick={onConfirm}>
                        {busy ? t('access.taking') : t('access.remove')}
                    </Button>
                </>
            }
        >
            <ErrorNote error={failed} />
            {adminWarning(row, [], viewer, otherAdmin, keepsThroughOrg, t)}
            <p>
                <Trans i18nKey="access.removeQuestion" ns="operate" values={{ name }} />
            </p>
            <p>
                <Trans i18nKey="access.have" ns="operate" values={{ roles: rolesNode(row.roles, auditT) }} />
            </p>
            <p className="soft">{t('access.removeWarning')}</p>
        </Dialog>
    )
}
