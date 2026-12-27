// SPDX-License-Identifier: Apache-2.0
// Confirming what a chat button asked for (08 §10.2, D-12.23). The link says what was pressed; whoever is
// signed in here is the requester, and the run starts through the same route as any other. Opening the page
// starts nothing.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, useParams } from '@tanstack/react-router'
import { useState } from 'react'
import { ApiError, api, type LinkView } from '../api.ts'
import { Button, ErrorNote, Page } from '../ui.tsx'
import { AskedFor, RunForm } from './run-form.tsx'

const TITLE = 'Confirm in Grant'

const OUTDATED = {
    release_changed: 'This card is out of date: the release has changed since it was posted.',
    action_unavailable: 'This card is out of date: that action is not available for this release any more.',
    project_archived: 'This project is archived, so nothing can be run in it.',
    config_invalid:
        'Grant cannot read this project’s published configuration. Ask a project builder to publish it again.'
}

export function ConfirmLink() {
    const { token } = useParams({ strict: false }) as { token: string }

    // Nothing the page holds for one link is kept for another.
    return <OneLink key={token} token={token} />
}

function OneLink({ token }: { token: string }) {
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

    return <Page title={TITLE}>{link.isPending ? 'Loading…' : <ErrorNote error={link.error} />}</Page>
}

/** The link is another organization's of this person: switching is one press. */
function SwitchOrganization({ error }: { error: ApiError }) {
    const queryClient = useQueryClient()
    const me = useQuery({ queryKey: ['me'], queryFn: api.me })
    const id = String(error.body.organizationId)
    const name = me.data?.organizations.find((organization) => organization.id === id)?.name
    const change = useMutation({
        mutationFn: () => api.setActiveOrganization(id),
        onSuccess: () => queryClient.resetQueries()
    })

    return (
        <Page title={TITLE}>
            <ErrorNote error={error} />
            <Button disabled={change.isPending} onClick={() => change.mutate()}>
                Switch to {name ?? 'that organization'}
            </Button>
            <ErrorNote error={change.error} />
        </Page>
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
    const queryClient = useQueryClient()
    const { action, environment, release, project, requester } = view

    return (
        <Page title={TITLE}>
            <AskedFor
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
                    viewerId: requester.id,
                    viewerEmail: requester.email,
                    fields: action?.inputs ?? [],
                    label: action?.label ?? 'it',
                    tag: release.tag,
                    environment: environment?.name
                }}
                unavailable={
                    view.outdated || !action ? OUTDATED[view.outdated ?? 'action_unavailable'] : undefined
                }
                onPress={onPress}
                onUnsure={onUnsure}
                mismatch="This link already asked for a run. Open the release to see it, or press the button on the card again to ask for another."
                onRefused={(error) => {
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
                    Open the release
                </Link>
            </p>
        </Page>
    )
}
