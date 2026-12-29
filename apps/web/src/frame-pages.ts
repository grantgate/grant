// SPDX-License-Identifier: Apache-2.0
// The pages the frame offers: the same list to the side bar and the command palette, so one addition is one
// entry. The icons are the menu's; the palette takes the labels and places.

import type { Permission } from '@grantgate/config-model'
import {
    ActionsIcon,
    ChatIcon,
    ConfigureIcon,
    ConnectionsIcon,
    ExportIcon,
    GlobeIcon,
    MembersIcon,
    PasskeyIcon,
    ProjectsIcon,
    ReleasesIcon,
    ReleaseTypesIcon,
    RulesIcon,
    RunsIcon,
    SendIcon,
    ShieldIcon,
    TokensIcon,
    VariablesIcon
} from '@grantgate/ui'
import type { LinkProps } from '@tanstack/react-router'
import { AuditIcon } from './audit-icon.tsx'
import { OverviewIcon } from './overview-icon.tsx'

/** The frame's words for its pages, as the locale files name them. */
export type FrameLabelKey =
    | 'nav.overview'
    | 'nav.projects'
    | 'nav.connections'
    | 'nav.members'
    | 'nav.apiTokens'
    | 'nav.audit'
    | 'nav.passkeys'
    | 'nav.releases'
    | 'nav.runs'
    | 'nav.configuration'
    | 'nav.environments'
    | 'nav.releaseTypes'
    | 'nav.actions'
    | 'nav.rules'
    | 'nav.channels'
    | 'nav.cards'
    | 'nav.variables'
    | 'nav.access'
    | 'nav.export'

export interface FramePage {
    id: string
    /** The menu's word for it, translated where the frame is drawn. */
    labelKey: FrameLabelKey
    to: LinkProps['to']
    Icon: typeof ProjectsIcon
    /** The menu marks a whole section, or only the page itself. */
    exact: boolean
    /** Offered only where the role includes it. */
    permission?: Permission
    /** Offered where the organization's role or the project's role includes it. */
    projectPermission?: Permission
    /** Offered only where the server offers passkeys. */
    passkey?: boolean
}

/** The pages of the organization, before a project is chosen. */
export const framePages: FramePage[] = [
    { id: 'overview', labelKey: 'nav.overview', to: '/', Icon: OverviewIcon, exact: true },
    { id: 'projects', labelKey: 'nav.projects', to: '/projects', Icon: ProjectsIcon, exact: true },
    {
        id: 'connections',
        labelKey: 'nav.connections',
        to: '/connections',
        Icon: ConnectionsIcon,
        exact: false
    },
    {
        id: 'members',
        labelKey: 'nav.members',
        to: '/members',
        Icon: MembersIcon,
        exact: true,
        permission: 'org.manage'
    },
    {
        id: 'tokens',
        labelKey: 'nav.apiTokens',
        to: '/tokens',
        Icon: TokensIcon,
        exact: true,
        permission: 'token.manage'
    },
    {
        id: 'audit',
        labelKey: 'nav.audit',
        to: '/audit',
        Icon: AuditIcon,
        exact: true,
        permission: 'audit.read'
    },
    {
        id: 'passkeys',
        labelKey: 'nav.passkeys',
        to: '/account/passkeys',
        Icon: PasskeyIcon,
        exact: true,
        passkey: true
    }
]

/** The pages of a project, under the frame's project. */
export const projectPages: FramePage[] = [
    {
        id: 'releases',
        labelKey: 'nav.releases',
        to: '/projects/$project/releases',
        Icon: ReleasesIcon,
        exact: false
    },
    { id: 'runs', labelKey: 'nav.runs', to: '/projects/$project/runs', Icon: RunsIcon, exact: false },
    {
        id: 'project-audit',
        labelKey: 'nav.audit',
        to: '/projects/$project/audit',
        Icon: AuditIcon,
        exact: true,
        projectPermission: 'audit.read'
    },
    {
        id: 'configuration',
        labelKey: 'nav.configuration',
        to: '/projects/$project',
        Icon: ConfigureIcon,
        exact: true
    },
    {
        id: 'environments',
        labelKey: 'nav.environments',
        to: '/projects/$project/configure/environments',
        Icon: GlobeIcon,
        exact: false
    },
    {
        id: 'release-types',
        labelKey: 'nav.releaseTypes',
        to: '/projects/$project/configure/release-types',
        Icon: ReleaseTypesIcon,
        exact: false
    },
    {
        id: 'actions',
        labelKey: 'nav.actions',
        to: '/projects/$project/configure/actions',
        Icon: ActionsIcon,
        exact: false
    },
    {
        id: 'rules',
        labelKey: 'nav.rules',
        to: '/projects/$project/configure/rules',
        Icon: RulesIcon,
        exact: false
    },
    {
        id: 'channels',
        labelKey: 'nav.channels',
        to: '/projects/$project/configure/channels',
        Icon: SendIcon,
        exact: false
    },
    {
        id: 'cards',
        labelKey: 'nav.cards',
        to: '/projects/$project/configure/cards',
        Icon: ChatIcon,
        exact: true
    },
    {
        id: 'variables',
        labelKey: 'nav.variables',
        to: '/projects/$project/configure/variables',
        Icon: VariablesIcon,
        exact: false
    },
    {
        id: 'access',
        labelKey: 'nav.access',
        to: '/projects/$project/access',
        Icon: ShieldIcon,
        exact: true,
        projectPermission: 'project.access.manage'
    },
    { id: 'export', labelKey: 'nav.export', to: '/projects/$project/export', Icon: ExportIcon, exact: true }
]

/** The frame's pages this person may open there. */
export function pagesFor(
    pages: readonly FramePage[],
    {
        signedIn,
        working,
        permissions,
        projectPermissions = [],
        passkey
    }: {
        signedIn: boolean
        working: boolean
        permissions: readonly Permission[]
        /** What the person may do in the project whose pages these are, where they are a project's. */
        projectPermissions?: readonly Permission[]
        passkey: boolean
    }
) {
    return pages.filter((page) => {
        if (page.passkey) return signedIn && passkey
        if (!working) return false
        if (page.permission && !permissions.includes(page.permission)) return false

        return (
            !page.projectPermission ||
            permissions.includes(page.projectPermission) ||
            projectPermissions.includes(page.projectPermission)
        )
    })
}
