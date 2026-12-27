// SPDX-License-Identifier: Apache-2.0
// What every page that writes a project's configuration stands on, the JSON page and the builder's: what is
// published, the one open draft, what the person may do, and what a first draft is made from.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api, apiFor, type Draft, type Me, type Project, type PublishedConfig } from './api.ts'
import type { PinnedOrganization } from './org-gate.tsx'
import { useProjectPermissions } from './project-access.ts'

export type Loaded = { draft: Draft; etag: string }

/** Where a project with nothing published starts: releases announced from CI, and one environment. */
export function starterDocument(schemaVersion: number, project: Pick<Project, 'slug' | 'name'>) {
    return {
        schemaVersion,
        project: { slug: project.slug, name: project.name },
        // Named, or its place as the only one would give it the colour of the first of a line.
        environments: [{ id: 'production', name: 'Production', color: 'orange' }],
        releaseTypes: [
            {
                id: 'release',
                name: 'Release',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ]
    }
}

/** What a first draft is made from: what is published, or before that the starter, named after the project. */
export const startingDocument = (
    published: PublishedConfig | null | undefined,
    schemaVersion: number,
    project: Pick<Project, 'slug' | 'name'>
): unknown => published?.document ?? starterDocument(schemaVersion, project)

export function useProjectDraft(project: string, me: Me, organization: PinnedOrganization) {
    const queryClient = useQueryClient()
    // By the roles in the organization and in this project, as the server judges each request.
    const access = useProjectPermissions(project, organization)
    const canConfigure = access.permissions?.includes('project.configure') === true
    const canPublish = access.permissions?.includes('project.publish') === true
    // Every request says which organization it is for, and the server refuses it once the session works in
    // another (09 D-09.27); the gate then stops the page.
    const { id: org, stopped } = organization
    // For the person the page is for: the server refuses once someone else is signed in, so that what one
    // person was refused is never sent again as another.
    const client = apiFor(org, me.user.id)
    const configKey = ['config', org, project]
    const draftKey = ['draft', org, project]
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const projects = useQuery({ queryKey: ['projects', org], queryFn: client.projects, enabled: !stopped })
    const published = useQuery({
        queryKey: configKey,
        queryFn: () => client.config(project),
        enabled: !stopped
    })
    const open = useQuery({
        queryKey: draftKey,
        queryFn: () => client.draft(project),
        enabled: canConfigure && !stopped
    })
    // Ids compare without case, as the server's do.
    const found = projects.data?.find((each) => each.slug === project || each.id === project.toLowerCase())

    /** Puts the draft the server just answered with where every page reads it from. */
    const keep = async (next: Loaded | null) => {
        // A fetch started before this answer would land after it and bring the older version back.
        await queryClient.cancelQueries({ queryKey: draftKey })
        queryClient.setQueryData(draftKey, next)
    }

    return {
        access,
        canConfigure,
        canPublish,
        client,
        configKey,
        draftKey,
        meta,
        projects,
        published,
        open,
        found,
        keep
    }
}
