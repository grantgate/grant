// SPDX-License-Identifier: Apache-2.0
// The organization's projects (09 §13.3): open one to write and publish its configuration, or create one.
// A new project starts empty: its configuration is a draft until someone publishes it.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { type FormEvent, useEffect, useState } from 'react'
import { ApiError } from '../api.ts'
import { OrgGate, type PinnedOrganization } from '../org-gate.tsx'
import { Button, ErrorNote } from '../ui.tsx'

export function Projects() {
    return (
        <OrgGate title="Projects">
            {(me, organization) => (
                // The gate says why it stopped; the list and the form belong to the organization it opened in,
                // and stay (what was typed included) until it works there again.
                <ProjectList
                    organization={organization}
                    canCreate={me.permissions.includes('project.create')}
                    canConfigure={me.permissions.includes('project.configure')}
                />
            )}
        </OrgGate>
    )
}

function ProjectList({
    organization,
    canCreate,
    canConfigure
}: {
    organization: PinnedOrganization
    canCreate: boolean
    canConfigure: boolean
}) {
    const queryClient = useQueryClient()
    const navigate = useNavigate()
    const { client } = organization
    const projects = useQuery({
        queryKey: ['projects', organization.id],
        queryFn: client.projects,
        enabled: !organization.stopped
    })
    const [slug, setSlug] = useState('')
    const [name, setName] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [created, setCreated] = useState<string | null>(null)

    // A create refused because the session works in another organization now: the gate checks, and stops the
    // page (the query cache does the same for the list).
    const moved = error instanceof ApiError && error.code === 'auth.organization_changed'

    useEffect(() => {
        if (moved) {
            void queryClient.invalidateQueries({ queryKey: ['me'] })
        }
    }, [moved, queryClient])

    const create = async (event: FormEvent) => {
        event.preventDefault()
        setBusy(true)
        setError(null)
        setCreated(null)

        try {
            const project = await client.createProject({ slug, name })

            await queryClient.invalidateQueries({ queryKey: ['projects'] })

            // Someone who cannot configure it would land on a page with nothing to do (project roles, which
            // would make its creator its admin, arrive in Phase 2).
            if (!canConfigure) {
                setCreated(project.name)
                setSlug('')
                setName('')
                return
            }

            await navigate({ to: '/projects/$project', params: { project: project.slug } })
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    return (
        <>
            {projects.isPending && <p>Loading projects…</p>}
            <ErrorNote error={projects.error} />
            {projects.data?.length === 0 && <p>This organization has no project yet.</p>}
            {projects.data && projects.data.length > 0 && (
                <ul className="space-y-1">
                    {projects.data.map((project) => (
                        <li key={project.id}>
                            <Link
                                to="/projects/$project"
                                params={{ project: project.slug }}
                                className="underline"
                            >
                                {project.name}
                            </Link>{' '}
                            <span className="text-sm">({project.slug})</span>{' '}
                            {project.archived && (
                                <>
                                    <span className="rounded-md border px-1.5 text-xs">Archived</span>{' '}
                                </>
                            )}
                            ·{' '}
                            <Link
                                to="/projects/$project/releases"
                                params={{ project: project.slug }}
                                className="text-sm underline"
                                aria-label={`Releases of ${project.name}`}
                            >
                                releases
                            </Link>
                        </li>
                    ))}
                </ul>
            )}
            {canCreate && canConfigure && (
                <p>
                    <Link to="/import" className="underline">
                        Import a project
                    </Link>{' '}
                    from an export or a template.
                </p>
            )}
            {canCreate ? (
                <form onSubmit={create} className="space-y-3">
                    <h2 className="text-xl font-semibold">New project</h2>
                    <label className="block">
                        <span className="text-sm font-medium">Name</span>
                        <input
                            className="mt-1 w-full rounded-md border px-3 py-2"
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                            placeholder="Web app"
                        />
                    </label>
                    <label className="block">
                        <span className="text-sm font-medium">Slug</span>
                        <input
                            className="mt-1 w-full rounded-md border px-3 py-2"
                            value={slug}
                            onChange={(event) => setSlug(event.target.value)}
                            placeholder="web-app"
                        />
                        <span className="text-sm">
                            Lowercase letters, digits and dashes; used in URLs and the API.
                        </span>
                    </label>
                    <Button type="submit" disabled={busy || organization.stopped}>
                        Create project
                    </Button>
                    <ErrorNote error={error} />
                    {created && (
                        <p role="status" className="text-sm">
                            Created {created}. An owner or admin of the organization configures it before it
                            takes releases.
                        </p>
                    )}
                </form>
            ) : (
                <p className="text-sm">Your role in this organization cannot create projects.</p>
            )}
        </>
    )
}
