// SPDX-License-Identifier: Apache-2.0
// A write to a member changes what that person may see (09 §10): each report sign-in makes of one is passed
// on, and then told to the feed, so that the person's open streams are judged again.

import type { AuthConfig } from '@grantgate/auth'
import type { ChangeFeed } from '@grantgate/core'

type Reports = Required<Pick<AuthConfig, 'onRolesTaken' | 'onMemberRemoved' | 'onMemberRoleChanged'>>

export function tellingMembers(reports: Reports, feed: Pick<ChangeFeed, 'tell'>): Reports {
    const also =
        <Said extends { organizationId: string; userId: string }>(report: (said: Said) => void) =>
        (said: Said) => {
            report(said)
            feed.tell({ kind: 'access', orgId: said.organizationId, userId: said.userId })
        }

    return {
        onRolesTaken: also(reports.onRolesTaken),
        onMemberRemoved: also(reports.onMemberRemoved),
        onMemberRoleChanged: also(reports.onMemberRoleChanged)
    }
}
