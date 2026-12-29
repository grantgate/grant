// SPDX-License-Identifier: Apache-2.0
// Confirming what a chat button asked for (08 §10.2, D-12.23). The link says what was pressed; whoever is
// signed in here is the requester, and the run starts through the same route as any other. Opening the page
// starts nothing.

import { MarkIcon, ShieldIcon } from '@grantgate/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, useParams } from '@tanstack/react-router'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, api, apiFor, type LinkView } from '../api.ts'
import { useAskAgainWhenRefused } from '../org-gate.tsx'
import { Button, ErrorNote } from '../ui.tsx'
import { AskedFor, RunForm } from './run-form.tsx'

const OUTDATED = {
    release_changed: 'press.outdatedRelease',
    action_unavailable: 'press.outdatedAction',
    project_archived: 'press.outdatedArchived',
    config_invalid: 'press.outdatedConfig'
} as const

/**
 * The page a chat button opens: one column, with what was pressed at its head, in the colour of the place it
 * acts on. Without one to show, the head is plain and holds the page's title.
 */
function Single({ head, color, children }: { head?: ReactNode; color?: string; children: ReactNode }) {
    const { t } = useTranslation('operate')
    const title = t('press.confirmTitle')

    return (
        <main id="main" tabIndex={-1} className="single">
            <header className={color ? 'request' : 'request request--plain'} data-place={color}>
                <p className="request__top">
                    <span className="request__brand">
                        <MarkIcon />
                        Grant
                    </span>
                    {head && <span>{title}</span>}
                </p>
                {head || <h1 className="title title--m">{title}</h1>}
            </header>
            <div className="single__body">{children}</div>
        </main>
    )
}

export function ConfirmLink() {
    const { token } = useParams({ strict: false }) as { token: string }

    // Nothing the page holds for one link is kept for another.
    return <OneLink key={token} token={token} />
}

function OneLink({ token }: { token: string }) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const link = useQuery({ queryKey: ['link', token], queryFn: () => api.openLink(token) })
    // A press whose answer was lost can be checked only from the form that made it, which the person is told
    // to keep open. So no read of the link takes the page away while that press is unsure, nor, once a check
    // has settled it, until the link has been read well again: the number is when it last had by then.
    const [kept, setKept] = useState<'unsure' | number | null>(null)
    if (typeof kept === 'number' && link.dataUpdatedAt !== kept) setKept(null)

    // These two before what was read earlier: another tab signed out, or changed organization.
    if (kept === null && link.error instanceof ApiError && link.error.status === 401) {
        return <Navigate to="/login" search={{ next: `/l/${token}` }} />
    }

    if (kept === null && link.error instanceof ApiError && link.error.code === 'auth.organization_changed') {
        return <SwitchOrganization error={link.error} />
    }

    const onUnsure = (unsure: boolean) => {
        // As the cache has it now: a read since the last render counts too.
        const readAt = queryClient.getQueryState(['link', token])?.dataUpdatedAt ?? 0
        setKept((was) => (unsure ? 'unsure' : was === 'unsure' ? readAt : was))
    }
    // What was read before a press made anew says nothing of it, so it is put aside with its error. What the
    // press is refused with has the link read again.
    const onPress = () => {
        setKept(null)
        queryClient.setQueryData<LinkView>(['link', token], (read) => read)
    }

    if (link.data) {
        return <Confirm view={link.data} token={token} onPress={onPress} onUnsure={onUnsure} />
    }

    return <Single>{link.isPending ? t('loading.generic') : <ErrorNote error={link.error} />}</Single>
}

/** The link is another organization's of this person: switching is one press. */
function SwitchOrganization({ error }: { error: ApiError }) {
    const { t } = useTranslation('operate')
    const queryClient = useQueryClient()
    const me = useQuery({ queryKey: ['me'], queryFn: api.me })
    const id = String(error.body.organizationId)
    const name = me.data?.organizations.find((organization) => organization.id === id)?.name
    const askAgain = useAskAgainWhenRefused()
    // Whoever was first read here: a switch is for them, not for who signed in since.
    const viewer = useRef<string>(undefined)
    viewer.current ??= me.data?.user.id
    const change = useMutation({
        mutationFn: () => apiFor(undefined, viewer.current).setActiveOrganization(id),
        onSuccess: () => queryClient.resetQueries(),
        onError: askAgain
    })

    return (
        <Single>
            <ErrorNote error={error} />
            <Button disabled={!me.data || change.isPending} onClick={() => change.mutate()}>
                {t('press.switchTo', { name: name ?? t('press.thatOrganization') })}
            </Button>
            <ErrorNote error={change.error ?? me.error} />
        </Single>
    )
}

function Confirm({
    view,
    token,
    onPress,
    onUnsure
}: {
    view: LinkView
    token: string
    onPress: () => void
    onUnsure: (unsure: boolean) => void
}) {
    const { t } = useTranslation('operate')
    const queryClient = useQueryClient()
    const { action, environment, release, project, requester } = view

    // What heads the page: what the link asks for while it can be pressed, and from a press on what was
    // pressed, whatever is read of the link since. Where the answer says nothing was run, it is as for a link
    // nobody pressed, which loses its head once it cannot be pressed.
    const asks =
        !view.outdated && action
            ? { action: action.label, tag: release.tag, project: project.name, environment }
            : null
    const [pressed, setPressed] = useState<typeof asks>(null)
    const [nothingRun, setNothingRun] = useState(false)
    // While a passkey is asked for, or an answer awaited, the press still stands.
    const [busy, setBusy] = useState(false)
    // As the form tells it, which is before it hands over the refusal.
    const unsure = useRef(false)
    const head = nothingRun && !busy ? asks : (pressed ?? asks)

    return (
        <Single
            color={head?.environment?.color}
            head={
                head && (
                    <>
                        {head.environment && (
                            <p className="request__place">
                                {head.environment.protected && <ShieldIcon />}
                                {head.environment.name}
                                {head.environment.protected && (
                                    <span className="sr">{t('press.protected')}</span>
                                )}
                            </p>
                        )}
                        <h1 className="title">
                            {head.action} {head.tag}
                        </h1>
                        <p>{head.project}</p>
                    </>
                )
            }
        >
            <AskedFor
                headed={Boolean(head)}
                action={action?.label}
                environment={environment}
                release={release}
                project={project}
                requester={requester}
            />
            <RunForm
                asking={{
                    request: {
                        releaseId: release.id,
                        releaseRevision: view.pressedRevision,
                        actionId: action?.id ?? '',
                        environmentId: environment?.id ?? null,
                        rev: view.configRevisionId ?? ''
                    },
                    // Once per person and link: asking again from here answers with the same run.
                    key: view.link.id,
                    confirm: 'yes',
                    organizationId: view.organizationId,
                    project: project.slug,
                    viewerId: requester.id,
                    viewerEmail: requester.email,
                    fields: action?.inputs ?? [],
                    label: action?.label ?? 'it',
                    tag: release.tag,
                    environment: environment?.name
                }}
                unavailable={
                    view.outdated || !action ? t(OUTDATED[view.outdated ?? 'action_unavailable']) : undefined
                }
                // Called again by a passkey confirmation, when the link may offer nothing any more.
                onPress={() => {
                    setPressed((was) => asks ?? was)
                    setNothingRun(false)
                    onPress()
                }}
                onUnsure={(value) => {
                    unsure.current = value
                    onUnsure(value)
                }}
                onBusy={setBusy}
                mismatch={t('press.linkMismatch')}
                onRefused={(error) => {
                    // A mismatch is of a run that was asked for. Any other refusal of a press that is not
                    // in doubt made nothing.
                    if (
                        !unsure.current &&
                        !(error instanceof ApiError && error.code === 'idempotency.mismatch')
                    ) {
                        setNothingRun(true)
                    }

                    if (
                        error instanceof ApiError &&
                        (error.status === 401 ||
                            error.code === 'run.stale_revision' ||
                            error.code === 'auth.session_changed' ||
                            error.code === 'auth.organization_changed')
                    ) {
                        void queryClient.invalidateQueries({ queryKey: ['link', token] })
                    }
                }}
            />
            <p className="text-sm">
                <Link
                    to="/projects/$project/releases/$releaseId"
                    params={{ project: project.slug, releaseId: release.id }}
                    className="underline"
                >
                    {t('press.openRelease')}
                </Link>
            </p>
        </Single>
    )
}
