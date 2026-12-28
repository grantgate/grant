// SPDX-License-Identifier: Apache-2.0
// The page an invitation link opens (12 §11.2). The token is in the fragment: it is read once, taken out of
// the address bar before any request, kept in this tab's storage while the browser allows it so a sign-in can
// come back to it, and sent only in the bodies of the view and accept requests. It is forgotten once the link
// is accepted or unusable, when the person is already a member, or when they leave. Opening the page accepts
// nothing; one button does.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { ApiError, api, type InvitationOffer } from '../api.ts'
import { Door } from '../door.tsx'
import { takeSignInError } from '../sign-in-errors.ts'
import { forgetTabToken, useTabToken } from '../tab-token.ts'
import { Button, ErrorNote, useShown } from '../ui.tsx'
import { SignInChoices } from './login.tsx'

export const invitationTokenKey = (id: string) => `grant.invitationToken.${id}`

const roleNames: Record<string, string> = { owner: 'Owner', admin: 'Admin', member: 'Member' }
const roleWords = (role: string) =>
    role
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => (Object.hasOwn(roleNames, part) ? roleNames[part] : part))
        .join(', ')

const reached = (error: unknown) =>
    error instanceof ApiError
        ? error
        : new Error('Grant could not be reached. Check your connection, then try again.')

export function AcceptInvitation() {
    const { id } = useParams({ strict: false }) as { id: string }

    return <OneInvitation key={id} id={id} />
}

function OneInvitation({ id }: { id: string }) {
    const queryClient = useQueryClient()
    const navigate = useNavigate()
    const key = invitationTokenKey(id)
    const taken = useTabToken(key)
    const token = taken.token
    const revision = taken.revision
    const shown = useShown()
    const [accepting, setAccepting] = useState(false)
    const [accepted, setAccepted] = useState(false)
    const [joinError, setJoinError] = useState<unknown>(null)
    const [signingOut, setSigningOut] = useState(false)
    const [signOutError, setSignOutError] = useState<unknown>(null)
    const me = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: token !== null })
    const viewer = me.data?.user.id ?? null
    const now = useRef({ revision, viewer })
    const previous = useRef({ revision, viewer })

    now.current = { revision, viewer }

    const offer = useQuery({
        queryKey: ['invitation', id, viewer, revision],
        queryFn: () => api.viewInvitation(id, token as string),
        enabled: token !== null && viewer !== null && !accepted,
        retry: false,
        // One link, one view: every read counts against the server's limit, and an offer already read stays
        // on the page through a focus or a reconnect.
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false
    })

    useEffect(() => {
        const before = previous.current
        const changedToken = before.revision !== revision
        const changedViewer = before.viewer !== null && before.viewer !== viewer

        previous.current = { revision, viewer }
        if (!changedToken && !changedViewer) return
        setAccepted(false)
        setAccepting(false)
        setJoinError(null)
        setSigningOut(false)
        setSignOutError(null)
        queryClient.removeQueries({ queryKey: ['invitation', id, before.viewer, before.revision] })
    }, [revision, viewer, id, queryClient])

    useEffect(() => {
        if (offer.data?.member) forgetTabToken(key, () => window.sessionStorage)
    }, [offer.data?.member, key])

    useEffect(() => {
        if (offer.error instanceof ApiError) {
            if (offer.error.status === 401) {
                void queryClient.invalidateQueries({ queryKey: ['me'] })
            }
            if (offer.error.code === 'invitation.unusable') {
                forgetTabToken(key, () => window.sessionStorage)
            }
        }
    }, [offer.error, queryClient, key])

    useEffect(() => {
        if (!(joinError instanceof ApiError)) return

        if (joinError.status === 401) {
            setJoinError(null)
            void queryClient.invalidateQueries({ queryKey: ['me'] })
        }
        if (joinError.code === 'invitation.unusable' || joinError.code === 'invitation.already_member') {
            forgetTabToken(key, () => window.sessionStorage)
        }
    }, [joinError, queryClient, key])

    async function signOut() {
        const forRevision = revision
        const forViewer = viewer
        const same = () =>
            shown.current && now.current.revision === forRevision && now.current.viewer === forViewer

        setSigningOut(true)
        setSignOutError(null)

        try {
            await api.signOut()
            queryClient.removeQueries({ queryKey: ['invitation', id] })
            await queryClient.invalidateQueries({ queryKey: ['me'] })
            if (same()) setJoinError(null)
        } catch (caught) {
            if (same()) setSignOutError(reached(caught))
        } finally {
            if (same()) setSigningOut(false)
        }
    }

    async function accept() {
        if (accepting || token === null || viewer === null) return

        const forRevision = revision
        const forViewer = viewer
        const organization = offer.data?.organization.id
        const same = () =>
            shown.current && now.current.revision === forRevision && now.current.viewer === forViewer

        setAccepting(true)
        setJoinError(null)

        try {
            await api.acceptInvitation(id, token)
            forgetTabToken(key, () => window.sessionStorage)
            if (!same()) return
            setAccepted(true)
            await queryClient.invalidateQueries({ queryKey: ['me'] })
            if (!same()) return
            await navigate({ to: '/' })
        } catch (caught) {
            if (!same()) return
            // The server may have taken them in before the answer was lost. Who they are now says so.
            if (
                organization &&
                !(caught instanceof ApiError && caught.code === 'invitation.already_member')
            ) {
                try {
                    await queryClient.cancelQueries({ queryKey: ['me'] })
                    const after = await queryClient.fetchQuery({
                        queryKey: ['me'],
                        queryFn: api.me,
                        staleTime: 0
                    })

                    if (same() && after?.organizations.some((each) => each.id === organization)) {
                        forgetTabToken(key, () => window.sessionStorage)
                        setAccepted(true)
                        await queryClient.invalidateQueries({ queryKey: ['me'] })
                        if (same()) await navigate({ to: '/' })
                        return
                    }
                } catch {
                    // The membership could not be checked: the refusal itself is what is shown.
                }
            }
            if (same()) setJoinError(caught)
        } finally {
            if (same()) setAccepting(false)
        }
    }

    function leave() {
        forgetTabToken(key, () => window.sessionStorage)
        queryClient.removeQueries({ queryKey: ['invitation', id] })
        void navigate({ to: '/' })
    }

    if (token === null) {
        return <NoTokenDoor kept={taken.kept} />
    }

    if (me.isPending && !me.data) {
        return <Door title="Organization invitation">Checking whether you are signed in…</Door>
    }

    if (me.isError && !me.data) {
        return (
            <Door title="Organization invitation">
                <ErrorNote error={reached(me.error)} />
                <Button onClick={() => void me.refetch()}>Try again</Button>
            </Door>
        )
    }

    if (!me.data) {
        const back = `/invitations/${encodeURIComponent(id)}`

        return (
            <Door title="Sign in to open your invitation">
                <p>Sign in to see and accept this invitation.</p>
                {!taken.kept && (
                    <ErrorNote
                        error={
                            new Error(
                                'This browser blocked keeping the link for a provider sign-in. Open the whole link again after signing in.'
                            )
                        }
                    />
                )}
                <SignInChoices next={back} errorTo={back} onPasskeySignedIn={() => {}} />
            </Door>
        )
    }

    // An offer already read stays on the page: a failed background read does not replace it.
    const viewError = offer.data ? undefined : offer.error
    const unusable =
        viewError instanceof ApiError && viewError.code === 'invitation.unusable'
            ? viewError
            : joinError instanceof ApiError && joinError.code === 'invitation.unusable'
              ? joinError
              : undefined
    const other =
        viewError instanceof ApiError && viewError.code === 'invitation.other_address'
            ? viewError
            : joinError instanceof ApiError && joinError.code === 'invitation.other_address'
              ? joinError
              : undefined
    const closed =
        joinError instanceof ApiError && joinError.code === 'invitation.already_member'
            ? joinError
            : undefined

    if (unusable) {
        return (
            <Door title="This invitation link does not work">
                <p>{unusable.message}</p>
            </Door>
        )
    }

    if (other) {
        return (
            <Door title="Sent to another address">
                <p>Signed in as {me.data.user.email}.</p>
                <ErrorNote error={other} />
                <Button disabled={signingOut} onClick={() => void signOut()}>
                    Sign out and use another address
                </Button>
                <ErrorNote error={signOutError} />
            </Door>
        )
    }

    if (offer.isPending) {
        return <Door title="Organization invitation">Checking the invitation…</Door>
    }

    if (offer.error && !offer.data) {
        if (offer.error instanceof ApiError && offer.error.status === 401) {
            return (
                <Door title="Organization invitation">
                    <p>Checking your sign-in…</p>
                    <Button onClick={() => void offer.refetch()}>Try again</Button>
                </Door>
            )
        }

        return (
            <Door title="Could not open this invitation">
                <ErrorNote error={reached(offer.error)} />
                <Button onClick={() => void offer.refetch()}>Try again</Button>
            </Door>
        )
    }

    if (closed || offer.data.member) {
        const detail = closed?.message ?? `You are a member of ${offer.data.organization.name} already.`

        return (
            <Door title="Already a member">
                <p>{detail}</p>
                <Button onClick={leave}>Go to Grant</Button>
            </Door>
        )
    }

    const invitation: InvitationOffer = offer.data

    return (
        <Door title={`Join ${invitation.organization.name}`}>
            {me.isError && <ErrorNote error={reached(me.error)} />}
            <p>
                You are invited to join <strong>{invitation.organization.name}</strong> as{' '}
                {roleWords(invitation.role)}.
            </p>
            <p>This invitation is for {invitation.email}.</p>
            <p>
                {invitation.invitedBy === null
                    ? 'Invited by someone no longer in Grant'
                    : `Invited by ${invitation.invitedBy}`}
                .
            </p>
            <p>Signed in as {me.data.user.email}.</p>
            <Button disabled={accepting} onClick={() => void accept()}>
                Accept invitation
            </Button>
            {joinError ? <ErrorNote error={reached(joinError)} /> : null}
        </Door>
    )
}

function NoTokenDoor({ kept }: { kept: boolean }) {
    const [signInError] = useState(takeSignInError)

    return (
        <Door title="Open the whole invitation link">
            <p>
                Open the whole link from your invitation again, exactly as it was sent: the part after{' '}
                <code>#</code> is needed, and a new tab or a link without it cannot open this invitation.
            </p>
            {!kept && (
                <ErrorNote
                    error={
                        new Error(
                            'This browser blocked keeping the link for a provider sign-in. Open the whole link again after signing in.'
                        )
                    }
                />
            )}
            <ErrorNote error={signInError} />
        </Door>
    )
}
