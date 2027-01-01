// SPDX-License-Identifier: Apache-2.0
// The page an invitation link opens (12 §11.2). The token is in the fragment: it is read once, taken out of
// the address bar before any request, kept in this tab's storage while the browser allows it so a sign-in can
// come back to it, and sent only in the bodies of the view and accept requests. It is forgotten once the link
// is accepted or unusable, when the person is already a member, or when they leave. Opening the page accepts
// nothing; one button does.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ApiError, api, apiFor, type InvitationOffer } from '../api.ts'
import { Door } from '../door.tsx'
import { errorLang, errorWord } from '../error-text.ts'
import { i18n } from '../i18n.ts'
import { useAskAgainWhenRefused } from '../org-gate.tsx'
import { useSignInError } from '../sign-in-errors.ts'
import { forgetTabToken, useTabToken } from '../tab-token.ts'
import { Button, ErrorNote, useShown } from '../ui.tsx'
import { SignInChoices } from './login.tsx'

export const invitationTokenKey = (id: string) => `grant.invitationToken.${id}`

const ROLE_KEYS = {
    owner: 'people.roleOwner',
    admin: 'people.roleAdmin',
    member: 'people.roleMember'
} as const
const roleWords = (role: string) => {
    const t = i18n.getFixedT(null, 'operate')

    return role
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => (Object.hasOwn(ROLE_KEYS, part) ? t(ROLE_KEYS[part as keyof typeof ROLE_KEYS]) : part))
        .join(', ')
}

const reached = (error: unknown) =>
    error instanceof ApiError ? error : new Error(i18n.getFixedT(null, 'operate')('people.reachError'))

export function AcceptInvitation() {
    const { id } = useParams({ strict: false }) as { id: string }

    return <OneInvitation key={id} id={id} />
}

function OneInvitation({ id }: { id: string }) {
    const { t } = useTranslation('operate')
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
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
            await apiFor(undefined, forViewer ?? undefined).signOut()
            queryClient.removeQueries({ queryKey: ['invitation', id] })
            await queryClient.invalidateQueries({ queryKey: ['me'] })
            if (same()) setJoinError(null)
        } catch (caught) {
            askAgain(caught)
            if (same()) setSignOutError(caught)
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
        return <Door title={t('people.invitationTitle')}>{t('people.checkingSignIn')}</Door>
    }

    if (me.isError && !me.data) {
        return (
            <Door title={t('people.invitationTitle')}>
                <ErrorNote error={reached(me.error)} />
                <Button onClick={() => void me.refetch()}>{t('people.tryAgain')}</Button>
            </Door>
        )
    }

    if (!me.data) {
        const back = `/invitations/${encodeURIComponent(id)}`

        return (
            <Door title={t('people.signInToOpen')}>
                <p>{t('people.signInToAccept')}</p>
                {!taken.kept && <ErrorNote error={new Error(t('people.blockedInviteLink'))} />}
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
            <Door title={t('people.invitationUnusable')}>
                <p lang={errorLang(unusable)}>{errorWord(unusable) ?? unusable.message}</p>
            </Door>
        )
    }

    if (other) {
        return (
            <Door title={t('people.otherAddress')}>
                <p>{t('people.signedInAs', { email: me.data.user.email })}</p>
                <ErrorNote error={other} />
                <Button disabled={signingOut} onClick={() => void signOut()}>
                    {t('people.signOutOther')}
                </Button>
                {signOutError !== null && <ErrorNote error={reached(signOutError)} />}
            </Door>
        )
    }

    if (offer.isPending) {
        return <Door title={t('people.invitationTitle')}>{t('people.checkingInvitation')}</Door>
    }

    if (offer.error && !offer.data) {
        if (offer.error instanceof ApiError && offer.error.status === 401) {
            return (
                <Door title={t('people.invitationTitle')}>
                    <p>{t('people.checkingSignInShort')}</p>
                    <Button onClick={() => void offer.refetch()}>{t('people.tryAgain')}</Button>
                </Door>
            )
        }

        return (
            <Door title={t('people.couldNotOpenInvitation')}>
                <ErrorNote error={reached(offer.error)} />
                <Button onClick={() => void offer.refetch()}>{t('people.tryAgain')}</Button>
            </Door>
        )
    }

    if (closed || offer.data.member) {
        const detail =
            (closed && errorWord(closed)) ??
            closed?.message ??
            t('people.alreadyMemberDetail', { organization: offer.data.organization.name })

        return (
            <Door title={t('people.alreadyMember')}>
                <p lang={closed ? errorLang(closed) : undefined}>{detail}</p>
                <Button onClick={leave}>{t('people.goToGrant')}</Button>
            </Door>
        )
    }

    const invitation: InvitationOffer = offer.data

    return (
        <Door title={t('people.joinOrganization', { organization: invitation.organization.name })}>
            {me.isError && <ErrorNote error={reached(me.error)} />}
            <p>
                <Trans
                    ns="operate"
                    i18nKey="people.joinInvite"
                    values={{
                        organization: <strong>{invitation.organization.name}</strong>,
                        role: roleWords(invitation.role)
                    }}
                />
            </p>
            <p>{t('people.inviteForEmail', { email: invitation.email })}</p>
            <p>
                {invitation.invitedBy === null
                    ? t('people.invitedByGone')
                    : t('people.invitedBy', { name: invitation.invitedBy })}
                .
            </p>
            <p>{t('people.signedInAs', { email: me.data.user.email })}</p>
            <Button disabled={accepting} onClick={() => void accept()}>
                {t('people.acceptInvitation')}
            </Button>
            {joinError ? <ErrorNote error={reached(joinError)} /> : null}
        </Door>
    )
}

function NoTokenDoor({ kept }: { kept: boolean }) {
    const { t } = useTranslation('operate')
    const signInError = useSignInError()

    return (
        <Door title={t('people.openWholeInvitation')}>
            <p>
                <Trans ns="operate" i18nKey="people.openWholeDetail" values={{ hash: <code>#</code> }} />
            </p>
            {!kept && <ErrorNote error={new Error(t('people.blockedInviteLink'))} />}
            <ErrorNote error={signInError} />
        </Door>
    )
}
