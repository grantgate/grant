// SPDX-License-Identifier: Apache-2.0
// The organization's projects (09 §13.3): open one to write and publish its configuration, or create one.
// A new project starts as a draft (empty, from a template, or from an import) until someone publishes it.

import { Button, Field, Stamp } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFor } from '../api.ts'
import { HelpBox } from '../help-button.tsx'
import { OrgGate, type PinnedOrganization, useAskAgainOnError, useAskAgainWhenRefused } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'

export function Projects() {
    const { t } = useTranslation('settings')

    return (
        <OrgGate title={t('projects.title')} help="projects" wide>
            {(me, organization) => (
                // The gate says why it stopped; the list and the form belong to the organization it opened in,
                // and stay (what was typed included) until it works there again. Of another one, they start over.
                <ProjectList
                    key={organization.id}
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
    const { t } = useTranslation('settings')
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
    const askAgain = useAskAgainWhenRefused()
    const connectorName = (kind: string) =>
        connectorKinds.data?.find((each) => each.kind === kind)?.name ?? kind
    const [slug, setSlug] = useState('')
    const [name, setName] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)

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
            // Where the session changed, the gate checks and stops the page.
            askAgain(caught)
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    return (
        <>
            {projects.isPending && <p>{t('projects.loading')}</p>}
            <ErrorNote error={projects.error} />
            {projects.data?.length === 0 && <p>{t('projects.empty')}</p>}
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
                                    {t('projects.archived')}
                                </Stamp>
                            )}
                            <Link
                                to="/projects/$project/releases"
                                params={{ project: project.slug }}
                                className="underline"
                                aria-label={t('projects.releasesOf', { project: project.name })}
                            >
                                {t('projects.releases')}
                            </Link>
                        </li>
                    ))}
                </ul>
            )}
            {canCreate ? (
                <section className="space-y-4">
                    <h2 className="h">{t('projects.newProject')}</h2>
                    {canConfigure ? (
                        <div className="space-y-4" hidden={organization.stopped}>
                            <p className="lede">{t('projects.intro')}</p>
                            {templates.isPending && !organization.stopped && (
                                <p>{t('projects.loadingTemplates')}</p>
                            )}
                            <ErrorNote error={templates.error}>
                                <button
                                    type="button"
                                    className="underline"
                                    onClick={() => void templates.refetch()}
                                >
                                    {t('projects.tryAgain')}
                                </button>
                            </ErrorNote>
                            {templates.data?.items.length === 0 && (
                                <p className="help">{t('projects.noTemplates')}</p>
                            )}
                            {templates.data && templates.data.items.length > 0 && (
                                <ul className="rows" aria-label={t('projects.templates')}>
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
                                                        ? t('projects.noConnection')
                                                        : template.requires.connectors.length === 1
                                                          ? t('projects.needsConnection', {
                                                                connector: connectorName(
                                                                    template.requires.connectors[0] as string
                                                                )
                                                            })
                                                          : t('projects.needsConnections', {
                                                                connectors:
                                                                    template.requires.connectors
                                                                        .map(connectorName)
                                                                        .join(t('projects.and')) || ''
                                                            })}
                                                </span>
                                            </div>
                                        </li>
                                    ))}
                                </ul>
                            )}
                            <p>
                                <Link to="/import" className="underline">
                                    {t('projects.importLink')}
                                </Link>{' '}
                                {t('projects.importRest')}
                            </p>
                        </div>
                    ) : (
                        <p className="help">{t('projects.cannotConfigure')}</p>
                    )}
                    <form onSubmit={create} className="form">
                        <h3 className="h">{t('projects.emptyProject')}</h3>
                        <Field
                            label={t('projects.name')}
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                            placeholder={t('projects.namePlaceholder')}
                        />
                        <HelpBox topic="project.slug" name={t('projects.slug')}>
                            <Field
                                label={t('projects.slug')}
                                hint={t('projects.slugHint')}
                                className="font-mono"
                                value={slug}
                                onChange={(event) => setSlug(event.target.value)}
                                placeholder={t('projects.slugPlaceholder')}
                            />
                        </HelpBox>
                        <Button type="submit" variant="main" disabled={busy || organization.stopped}>
                            {t('projects.create')}
                        </Button>
                        <ErrorNote error={error} />
                    </form>
                </section>
            ) : (
                <p className="help">{t('projects.cannotCreate')}</p>
            )}
        </>
    )
}
