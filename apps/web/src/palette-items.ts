// SPDX-License-Identifier: Apache-2.0
// What the command palette offers, and how its matches are searched and ordered. Pure: the page, not the
// component, so the list and the order can be tested without React.

import type { Permission, ReleaseStatus } from '@grantgate/config-model'
import type { LinkProps } from '@tanstack/react-router'
import { actionsOf, releaseTypesOf } from './action-facts.ts'
import type { ListedRelease, Me, Project } from './api.ts'
import { member } from './draft-document.ts'
import { type FrameLabelKey, framePages, pagesFor, projectPages } from './frame-pages.ts'
import { ruleName, rulesOf } from './rule-words.ts'

export interface PaletteItem {
    id: string
    group: string
    label: string
    hint?: string
    to: LinkProps['to']
    params?: Record<string, string>
    search?: Record<string, string>
}

export interface PaletteGroup {
    name: string
    items: PaletteItem[]
}

const PROJECT = 'This project'
const PROJECTS = 'Projects'
const ELSEWHERE = 'Elsewhere'

/** The palette's own words, from its locale section; English stands where none are passed. */
export interface PaletteWords {
    project: string
    projects: string
    elsewhere: string
    /** A release's state word in the language shown. */
    status: (status: ReleaseStatus) => string
}

/** What the answers a page already holds say a person may open. */
export function itemsOf({
    me,
    project,
    organization,
    projects,
    document,
    releases,
    projectPermissions = [],
    passkey,
    name = (key: FrameLabelKey) => key,
    words
}: {
    me: Me
    project: string | undefined
    organization: string | undefined
    projects: readonly Project[]
    document: unknown
    releases: readonly ListedRelease[]
    /** What the person may do in this project, where the palette has read it. */
    projectPermissions?: readonly Permission[]
    passkey: boolean
    /** The words of the frame's pages, by their key in the locale files. */
    name?: (key: FrameLabelKey) => string
    words?: Partial<PaletteWords>
}): PaletteItem[] {
    const group = {
        project: words?.project ?? PROJECT,
        projects: words?.projects ?? PROJECTS,
        elsewhere: words?.elsewhere ?? ELSEWHERE
    }
    const items: PaletteItem[] = []
    const seen = new Set<string>()
    const add = (item: PaletteItem) => {
        if (!seen.has(item.id)) {
            seen.add(item.id)
            items.push(item)
        }
    }

    for (const page of pagesFor(framePages, {
        signedIn: true,
        working: organization !== undefined,
        permissions: me.permissions,
        passkey
    })) {
        add({ id: page.id, group: group.elsewhere, label: name(page.labelKey), to: page.to })
    }
    for (const each of projects) {
        add({
            id: `project-${each.id}`,
            group: group.projects,
            label: each.name,
            hint: each.slug,
            to: '/projects/$project',
            params: { project: each.slug }
        })
    }
    if (!project || !organization) return items

    for (const page of pagesFor(projectPages, {
        signedIn: true,
        working: true,
        permissions: me.permissions,
        projectPermissions,
        passkey
    })) {
        add({
            id: page.id,
            group: group.project,
            label: name(page.labelKey),
            to: page.to,
            params: { project }
        })
    }
    for (const type of releaseTypesOf(document)) {
        if (!type.id) continue
        add({
            id: `release-type-${type.id}`,
            group: group.project,
            label: type.name,
            hint: 'Release type',
            to: '/projects/$project/configure/release-types/$type',
            params: { project, type: type.id }
        })
    }
    for (const action of actionsOf(document)) {
        if (typeof action.id !== 'string' || !action.id) continue
        add({
            id: `action-${action.id}`,
            group: group.project,
            label: String(member(action, 'label') || action.id),
            hint: 'Action',
            to: '/projects/$project/configure/actions/$action',
            params: { project, action: action.id }
        })
    }
    for (const rule of rulesOf(document)) {
        if (typeof rule.id !== 'string' || !rule.id) continue
        add({
            id: `rule-${rule.id}`,
            group: group.project,
            label: ruleName(rule),
            hint: 'Rule',
            to: '/projects/$project/configure/rules/$rule',
            params: { project, rule: rule.id }
        })
    }
    for (const release of releases) {
        add({
            id: `release-${release.id}`,
            group: group.project,
            label: release.tag,
            hint: [
                release.type && releaseTypesOf(document).find((each) => each.id === release.type)?.name,
                words?.status?.(release.status) ?? release.status
            ]
                .filter(Boolean)
                .join(' · '),
            to: '/projects/$project/releases/$releaseId',
            params: { project, releaseId: release.id }
        })
    }

    return items
}

/** The items whose every word of the query is in their label, hint or group; the best match first. */
export function matching(items: readonly PaletteItem[], query: string): PaletteItem[] {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return [...items]
    const wordAt = (item: PaletteItem) => `${item.label} ${item.hint ?? ''} ${item.group}`.toLowerCase()
    const rank = (item: PaletteItem) => {
        const label = item.label.toLowerCase()
        return label === query.trim().toLowerCase()
            ? 0
            : label.startsWith(words[0] as string)
              ? 1
              : label.includes(words[0] as string)
                ? 2
                : 3
    }

    return items
        .filter((item) => words.every((word) => wordAt(item).includes(word)))
        .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
}

/** The matches as they are drawn: groups by their best match (a project's own first with no query), items by rank. */
export function grouped(
    items: readonly PaletteItem[],
    query: string,
    project: boolean,
    groups: { project?: string; projects?: string; elsewhere?: string } = {}
): PaletteGroup[] {
    const orderOf = {
        project: groups.project ?? PROJECT,
        projects: groups.projects ?? PROJECTS,
        elsewhere: groups.elsewhere ?? ELSEWHERE
    }
    const matched = matching(items, query)
    const by = new Map<string, PaletteItem[]>()
    for (const item of matched) {
        const at = by.get(item.group) ?? []
        at.push(item)
        by.set(item.group, at)
    }
    const order = query.trim()
        ? [...by.keys()]
        : (project
              ? [orderOf.project, orderOf.projects, orderOf.elsewhere]
              : [orderOf.projects, orderOf.elsewhere]
          ).filter((name) => by.has(name))

    return order.map((name) => ({ name, items: by.get(name) ?? [] }))
}
