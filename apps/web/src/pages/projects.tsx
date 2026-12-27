// SPDX-License-Identifier: Apache-2.0
// The organization's projects (09 §13.3): open one to write and publish its configuration, or create one.
// A new project starts empty: its configuration is a draft until someone publishes it.

import { Button, Field, Stamp } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { type FormEvent, useEffect, useState } from 'react'
import { ApiError } from '../api.ts'
import { OrgGate, type PinnedOrganization } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'

export function Projects() {
    return (
        <OrgGate title="Projects" wide>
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

        try {
            const project = await client.createProject({ slug, name })

            await queryClient.invalidateQueries({ queryKey: ['projects'] })

            // Whoever may create a project runs the one they created (12 §12.3): its page is theirs.
            await navigate({ to: '/projects/$project', params: { project: project.slug } })
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    return (
        <>
            {canCreate && canConfigure && (
                <p>
                    <Link to="/import" className="btn">
                        Import a project
                    </Link>{' '}
                    from an export or a template.
                </p>
            )}
            {projects.isPending && <p>Loading projects…</p>}
            <ErrorNote error={projects.error} />
            {projects.data?.length === 0 && <p>This organization has no project yet.</p>}
            {projects.data && projects.data.length > 0 && (
                <ul className="rows">
                    {projects.data.map((project) => (
                        <li key={project.id}>
                            <div className="rows__main">
                                <Link
                                    to="/projects/$project"
                                    params={{ project: project.slug }}
                                    className="rows__name"
                                >
                                    {project.name}
                                </Link>
                                <code className="rows__under">{project.slug}</code>
                            </div>
                            {project.archived && (
                                <Stamp tone="quiet" glyph="stop">
                                    Archived
                                </Stamp>
                            )}
                            <Link
                                to="/projects/$project/releases"
                                params={{ project: project.slug }}
                                className="underline"
                                aria-label={`Releases of ${project.name}`}
                            >
                                releases
                            </Link>
                        </li>
                    ))}
                </ul>
            )}
            {canCreate ? (
                <form onSubmit={create} className="form">
                    <h2 className="h">New project</h2>
                    <Field
                        label="Name"
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        placeholder="Web app"
                    />
                    <Field
                        label="Slug"
                        hint="Lowercase letters, digits and dashes; used in URLs and the API."
                        className="font-mono"
                        value={slug}
                        onChange={(event) => setSlug(event.target.value)}
                        placeholder="web-app"
                    />
                    <Button type="submit" variant="main" disabled={busy || organization.stopped}>
                        Create project
                    </Button>
                    <ErrorNote error={error} />
                </form>
            ) : (
                <p className="help">Your role in this organization cannot create projects.</p>
            )}
        </>
    )
}
