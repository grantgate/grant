// SPDX-License-Identifier: Apache-2.0
// What a release's status and ref mean beyond the release itself, shared by announce (which queues a card
// when there is one to show) and the card job (which shows it), so the two never disagree.

import type { CardEvent, ReleaseStatus } from '@grantgate/config-model'

/**
 * The card event a release in this status shows, if any (10 §13). A release still building has no card yet;
 * what a superseded or withdrawn release's card shows is not decided (08 D-08.25), so its card stays as it was.
 */
export function releaseCardEvent(status: ReleaseStatus): CardEvent | undefined {
    return status === 'ready' ? 'release.ready' : status === 'failed' ? 'release.failed' : undefined
}

/**
 * The branch a ref names (`refs/heads/main` → `main`). A tag ref names none, nor does the tag's own name
 * (CI's GITHUB_REF_NAME). Any other ref (`refs/pull/42/merge`, `refs/remotes/…`) is kept whole: a type that
 * lists branches takes it only if a glob names it, so a pull request build cannot pass for `main` (03 D-03.30).
 */
export function branchOf(ref: string | null, tag: string): string | null {
    if (!ref || ref === tag || ref.startsWith('refs/tags/')) {
        return null
    }

    return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}
