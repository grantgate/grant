// SPDX-License-Identifier: Apache-2.0
// The organization's projects (09 §13.3): open one to write and publish its configuration, or create one.
// A new project starts as a draft (empty, from a template, or from an import) until someone publishes it.

import { Button, Field, Stamp } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { type FormEvent, useEffect, useState } from 'react'
import { ApiError, apiFor } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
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
    const { client, viewer } = organization
    const projects = useQuery({
        queryKey: ['projects', organization.id],
        queryFn: client.projects,
        enabled: !organization.stopped
    })
    const templates = useQuery({
        queryKey: ['templates', organization.id, viewer],
        queryFn: () => apiFor(organization.id, viewer).templates(),
        enabled: canCreate && canConfigure && !organization.stopped
    })
    const connectorKinds = useQuery({
        queryKey: ['connector-kinds', organization.id],
        queryFn: () => client.connectorKinds(),
        enabled: canCreate && canConfigure && !organization.stopped
    })
    useAskAgainOnError(templates.error)
    const connectorName = (kind: string) =>
        connectorKinds.data?.find((each) => each.kind === kind)?.name ?? kind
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
                <section className="space-y-4">
                    <h2 className="h">New project</h2>
                    {canConfigure ? (
                        <div className="space-y-4" hidden={organization.stopped}>
                            <p className="lede">
                                Start from a template, or import an export from another Grant.
                            </p>
                            {templates.isPending && !organization.stopped && <p>Loading templates…</p>}
                            <ErrorNote error={templates.error}>
                                <button
                                    type="button"
                                    className="underline"
                                    onClick={() => void templates.refetch()}
                                >
                                    Try again
                                </button>
                            </ErrorNote>
                            {templates.data?.items.length === 0 && (
                                <p className="help">No templates are available.</p>
                            )}
                            {templates.data && templates.data.items.length > 0 && (
                                <ul className="rows" aria-label="Templates">
                                    {templates.data.items.map((template) => (
                                        <li key={template.id}>
                                            <div className="rows__main">
                                                <Link
                                                    to="/import"
                                                    search={{ template: template.id }}
                                                    className="rows__name"
                                                >
                                                    {template.name}
                                                </Link>
                                                <span className="rows__under">{template.description}</span>
                                                <span className="rows__under">
                                                    {template.requires.connectors.length === 0
                                                        ? 'Needs no connection'
                                                        : `Needs a ${template.requires.connectors.map(connectorName).join(' and ')} connection${template.requires.connectors.length === 1 ? '' : 's'}`}
                                                </span>
                                            </div>
                                        </li>
                                    ))}
                                </ul>
                            )}
                            <p>
                                <Link to="/import" className="underline">
                                    Import a project
                                </Link>{' '}
                                from an export of another Grant.
                            </p>
                        </div>
                    ) : (
                        <p className="help">
                            Starting from a template or importing an export also writes the new project's
                            configuration, which needs the project.configure permission. Ask an owner or admin
                            of the organization for it, or start with an empty project below.
                        </p>
                    )}
                    <form onSubmit={create} className="form">
                        <h3 className="h">Empty project</h3>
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
                </section>
            ) : (
                <p className="help">Your role in this organization cannot create projects.</p>
            )}
        </>
    )
}
