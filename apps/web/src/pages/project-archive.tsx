// SPDX-License-Identifier: Apache-2.0
// Archiving and restoring a project (09 §13.3): the note on each page of an archived one, with its way back,
// and the button that archives one in use. Both ask the server who the person is in the project, so that a
// button is offered to those it would let.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { ApiError, apiFor, type Project } from '../api.ts'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { Button, ErrorNote } from '../ui.tsx'

const accessKey = (project: string, organization: PinnedOrganization) =>
    ['project-access', organization.id, organization.viewer, project] as const

/** Whether the person may configure the project, by their roles in the organization and in it. */
function useCanConfigure(project: string, organization: PinnedOrganization) {
    const access = useQuery({
        queryKey: accessKey(project, organization),
        // For the person it is kept under: refused once someone else is signed in.
        queryFn: () => apiFor(organization.id, organization.viewer).projectPermissions(project),
        enabled: !organization.stopped,
        gcTime: 0
    })

    return {
        may: access.data?.permissions.includes('project.configure'),
        error: access.error
    }
}

/**
 * Sends the change once however often it is asked. `project` is its id: a slug can move to another project
 * while the person is deciding. What the server answers is shown at once, and the list is read again.
 */
function useArchiving(project: string, organization: PinnedOrganization, done: () => void) {
    const queryClient = useQueryClient()
    const askAgainWhenRefused = useAskAgainWhenRefused()
    const sending = useRef(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const send = async (archived: boolean) => {
        // A second press arrives before the button is disabled.
        if (sending.current) return
        sending.current = true
        setBusy(true)
        setError(null)

        try {
            // For the person the page is for: refused once someone else is signed in.
            const changed = await apiFor(organization.id, organization.viewer).setProjectArchived(
                project,
                archived
            )
            const listKey = ['projects', organization.id]

            // A read under way answers from before the change. And the next one may fail.
            await queryClient.cancelQueries({ queryKey: listKey })
            queryClient.setQueryData<Project[]>(listKey, (list) =>
                list?.map((each) => (each.id === changed.id ? { ...each, archived: changed.archived } : each))
            )
            done()
            await queryClient.invalidateQueries({ queryKey: ['projects'] })
        } catch (caught) {
            setError(caught)
            askAgainWhenRefused(caught)
            // The role in the project may be what changed.
            if (caught instanceof ApiError && caught.code === 'auth.forbidden') {
                void queryClient.invalidateQueries({ queryKey: accessKey(project, organization) })
            }
        } finally {
            sending.current = false
            setBusy(false)
        }
    }

    return { send, busy, error, clear: () => setError(null) }
}

/** What an archived project no longer does, and its way back. `focus` when this page has just archived it. */
export function ArchivedNote({
    project,
    organization,
    focus,
    onFocused,
    onRestored
}: {
    /** Its id. */
    project: string
    organization: PinnedOrganization
    focus: boolean
    /** The focus is taken once: a later note, from another person's change, leaves it where it is. */
    onFocused?: () => void
    onRestored: () => void
}) {
    const note = useRef<HTMLDivElement>(null)
    const { may, error: accessError } = useCanConfigure(project, organization)
    const { send, busy, error } = useArchiving(project, organization, onRestored)

    useEffect(() => {
        if (!focus) return
        note.current?.focus()
        onFocused?.()
    }, [focus, onFocused])

    return (
        <div
            ref={note}
            tabIndex={-1}
            className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm"
        >
            <p>This project is archived: it takes no new releases and starts no runs.</p>
            {may && (
                <Button disabled={busy || organization.stopped} onClick={() => void send(false)}>
                    {busy ? 'Restoring…' : 'Restore project'}
                </Button>
            )}
            {may === false && (
                <p>
                    A builder or project admin of this project, or an owner or admin of the organization, can
                    restore it.
                </p>
            )}
            <ErrorNote error={error ?? accessError} />
        </div>
    )
}

/** For the configuration page of a project in use: archives it, once it has said what that stops. */
export function ArchiveProject({
    project,
    name,
    organization,
    onArchived
}: {
    /** Its id. */
    project: string
    name: string
    organization: PinnedOrganization
    onArchived: () => void
}) {
    const { may, error: accessError } = useCanConfigure(project, organization)
    const [asking, setAsking] = useState(false)
    const { send, busy, error, clear } = useArchiving(project, organization, onArchived)
    const question = useRef<HTMLHeadingElement>(null)
    const opener = useRef<HTMLDivElement>(null)
    const asked = useRef(false)

    // The question takes the focus as it opens, and gives it back to what opened it.
    useEffect(() => {
        if (asking) {
            asked.current = true
            question.current?.focus()
        } else if (asked.current) {
            opener.current?.querySelector('button')?.focus()
        }
    }, [asking])

    // With no button, what says why stays: the role could not be read, or was taken away as it was used.
    if (!may) return <ErrorNote error={error ?? accessError} />

    if (!asking) {
        return (
            <div ref={opener} className="max-w-xs">
                <Button disabled={organization.stopped} onClick={() => setAsking(true)}>
                    Archive project
                </Button>
            </div>
        )
    }

    return (
        <section aria-labelledby="archive-question" className="space-y-3 rounded-md border p-3 text-sm">
            <h2 id="archive-question" ref={question} tabIndex={-1} className="text-base font-semibold">
                Archive {name}?
            </h2>
            <p>
                An archived project starts nothing new: it takes no announcements, no run can be started or
                approved in it, a queued run is not sent, and its new cards have no buttons and recommend
                nothing.
            </p>
            <p>
                What was already sent still runs to its end and says so: its reports, checklist ticks,
                finishing, cancelling and rejecting all work.
            </p>
            <p>
                Nothing is deleted and the slug stays. The configuration can still be edited and published:
                publishing starts nothing while the project is archived. It can be restored here.
            </p>
            <div className="flex max-w-md gap-3">
                <Button disabled={busy || organization.stopped} onClick={() => void send(true)}>
                    {busy ? 'Archiving…' : 'Archive project'}
                </Button>
                <Button
                    disabled={busy}
                    onClick={() => {
                        clear()
                        setAsking(false)
                    }}
                >
                    Keep the project
                </Button>
            </div>
            <ErrorNote error={error} />
        </section>
    )
}
