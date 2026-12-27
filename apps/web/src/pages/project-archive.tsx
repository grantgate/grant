// SPDX-License-Identifier: Apache-2.0
// Archiving and restoring a project (09 §13.3): the note on each page of an archived one, with its way back,
// and the button that archives one in use. Both ask the server who the person is in the project, so that a
// button is offered to those it would let.

import { Button, WarnIcon } from '@grantgate/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { apiFor, type Project } from '../api.ts'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { useProjectPermissions } from '../project-access.ts'
import { AccessNote } from '../project-access-note.tsx'
import { ErrorNote } from '../ui.tsx'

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
    id,
    saysAccess,
    organization,
    focus,
    onFocused,
    onRestored
}: {
    /** As the page's address has it: the roles are read under it, as the rest of the page reads them. */
    project: string
    /** What the change is sent for. */
    id: string
    /** Off where the page says itself that the roles could not be read. */
    saysAccess: boolean
    organization: PinnedOrganization
    focus: boolean
    /** The focus is taken once: a later note, from another person's change, leaves it where it is. */
    onFocused?: () => void
    onRestored: () => void
}) {
    const note = useRef<HTMLDivElement>(null)
    const access = useProjectPermissions(project, organization)
    const may = access.permissions?.includes('project.configure')
    const { send, busy, error } = useArchiving(id, organization, onRestored)

    useEffect(() => {
        if (!focus) return
        note.current?.focus()
        onFocused?.()
    }, [focus, onFocused])

    return (
        <div ref={note} tabIndex={-1} className="caution">
            <p>
                <WarnIcon />
                This project is archived: it takes no new releases and starts no runs.
            </p>
            {may && (
                <Button disabled={busy || organization.stopped} onClick={() => void send(false)}>
                    {busy ? 'Restoring…' : 'Restore project'}
                </Button>
            )}
            {may === false && (
                <p className="help">
                    A builder or project admin of this project, or an owner or admin of the organization, can
                    restore it.
                </p>
            )}
            <ErrorNote error={error} />
            {saysAccess && (
                <AccessNote access={access} unknown="So this page cannot say whether you may restore it." />
            )}
        </div>
    )
}

/** For the configuration page of a project in use: archives it, once it has said what that stops. */
export function ArchiveProject({
    project,
    id,
    name,
    organization,
    onArchived
}: {
    /** As the page's address has it. */
    project: string
    id: string
    name: string
    organization: PinnedOrganization
    onArchived: () => void
}) {
    const may = useProjectPermissions(project, organization).permissions?.includes('project.configure')
    const [asking, setAsking] = useState(false)
    const { send, busy, error, clear } = useArchiving(id, organization, onArchived)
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

    // The role taken away as it was used: the refusal stays. One that cannot be read is said by the editor.
    if (!may) return <ErrorNote error={error} />

    if (!asking) {
        return (
            <div ref={opener} className="later">
                <Button disabled={organization.stopped} onClick={() => setAsking(true)}>
                    Archive project
                </Button>
            </div>
        )
    }

    return (
        <section aria-labelledby="archive-question" className="sections later">
            <h2 id="archive-question" ref={question} tabIndex={-1} className="h">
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
            <div className="actions">
                <Button
                    variant="danger"
                    disabled={busy || organization.stopped}
                    onClick={() => void send(true)}
                >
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
