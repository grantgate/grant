// SPDX-License-Identifier: Apache-2.0
// What the older release route reads and writes (.plan/15 §7): the organization it serves by its slug, the
// mapping of repositories to projects in `instance_setting` (10 §11.5), and secrets of the organization
// itself (scope `org`, D-10.15).

import type { OrgScope } from '@grantgate/core'
import type { SealedSecretRow } from './connection-store.ts'

/** One row per organization: the switch names one of them, and another does not inherit its mapping. */
export const legacyShimKey = (orgId: string) => `legacy_shim:${orgId}`

/** The scope of secrets that belong to the organization itself. */
export const ORG_SECRET_SCOPE = 'org'

export interface OrgSecretRow extends SealedSecretRow {
    updatedAt: Date
}

export interface LegacyShimStore {
    /** The id of the organization whose URL name is `slug`, as stored. */
    findOrganizationBySlug(slug: string): Promise<string | undefined>
    /** What was last saved, as it was saved: whoever reads it checks it. */
    getLegacyShimSetting(scope: OrgScope): Promise<unknown>
    /**
     * Writes the setting. With `over`, only while what is stored is still `over.read` (`undefined`: nothing),
     * so that one save cannot undo another unseen. False, and nothing written, otherwise.
     */
    saveLegacyShimSetting(
        scope: OrgScope,
        setting: Record<string, unknown>,
        now: Date,
        over?: { read: unknown }
    ): Promise<boolean>
    readOrgSecret(scope: OrgScope, name: string): Promise<OrgSecretRow | undefined>
    /**
     * Writes version 1 when the organization has no secret of this name, or the version after the one stored
     * in the same row. False, and nothing written, otherwise: another write got there first.
     */
    writeOrgSecret(scope: OrgScope, item: SealedSecretRow, by: string, now: Date): Promise<boolean>
}
