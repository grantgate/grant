// SPDX-License-Identifier: Apache-2.0
// Announcing a release from CI with a project CI token (.plan/09 §7.1, §13.4). The token is sent only to the
// Grant URL it is given, and over plain HTTP only to this machine.

import type { AnnounceStatus } from '@grantgate/config-model/enums'
import { API_BASE_PATH, type FetchLike, GrantApiError, postJson } from './http.ts'

export type { AnnounceStatus }

/** The announce body (09 §13.4). Other keys are allowed: a field's `from` path may read them. */
export interface ReleaseAnnouncement {
    tag: string
    /** The release type's id; the tag must then match it. */
    type?: string
    commit?: string
    /** `refs/heads/<branch>`, `refs/tags/<tag>` or a branch name. */
    ref?: string
    /** The release or build page. */
    url?: string
    status?: AnnounceStatus
    /** The CI run's attempt (GITHUB_RUN_ATTEMPT): tells a re-run from a late result. */
    attempt?: number
    fields?: Record<string, unknown>
    /**
     * Who wrote the release. Left out, a release of the same commit keeps the authors it has; `[]` clears
     * them. Grant keeps no email address.
     */
    authors?: ReleaseAuthor[]
    /**
     * What is in the release, newest first. Left out, a release of the same commit keeps the list it has;
     * `[]` clears it. Grant keeps the first line of each message and no email address. A re-run of CI can
     * compute another list for the same commit: leave it out then.
     */
    changes?: ReleaseChange[]
    /** The CI run that built it, an https URL. Left out, a release of the same commit keeps it. */
    buildUrl?: string | null
    [key: string]: unknown
}

export interface ReleaseChange {
    message?: string
    sha?: string
    author?: { name?: string; login?: string | null } | null
    pr?: number
    prUrl?: string
    issues?: string[]
    committedAt?: string
}

export interface ReleaseAuthor {
    name: string
    login?: string | null
    commits?: number
}

export type AnnounceOutcome = 'created' | 'unchanged' | 'updated' | 'status_changed' | 'reannounced'

export interface AnnouncedRelease {
    outcome: AnnounceOutcome
    release: {
        id: string
        projectId: string
        type: string
        tag: string
        version: string
        commitSha: string | null
        ref: string | null
        url: string | null
        status: string
        revision: number
        fields: Record<string, unknown>
        /** The most commits first. */
        authors: Array<{ name: string; login: string | null; commits: number }>
        buildUrl: string | null
        changesCount: number
    }
    warnings: Array<{ field: string; message: string }>
}

export interface GrantTarget {
    /** Where Grant is, such as https://grant.acme.dev. */
    baseUrl: string
    /** A project CI token (`grant_ci_…`). */
    token: string
    /** The project's id or slug. */
    project: string
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** The Grant URL, checked: https, or http to this machine only, so a token never crosses a network in clear. */
export function grantBaseUrl(raw: string | undefined): string {
    const usage = (message: string): never => {
        throw new GrantApiError(0, 'usage', message)
    }

    if (!raw || raw.trim() === '') {
        return usage('GRANT_URL is not set. Set it to the address of Grant, such as https://grant.acme.dev.')
    }

    let url: URL

    try {
        url = new URL(raw.trim())
    } catch {
        return usage(
            // Not echoed: a mistyped URL may still hold a password.
            'GRANT_URL is not a URL. Set it to the address of Grant, such as https://grant.acme.dev.'
        )
    }

    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
        return usage(
            'GRANT_URL must be an https:// URL (http:// only for localhost), so the token is not sent in clear.'
        )
    }

    if (url.username || url.password || url.search || url.hash) {
        return usage(
            'GRANT_URL must be only the address of Grant, without credentials, a query or a fragment.'
        )
    }

    // Not `href`: a bare `?` or `#` passes the checks above, and the API path would land inside it.
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

const isText = (value: unknown) => typeof value === 'string'
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

/** Grant's answer, with every part a caller reads: anything else came from something in front of it. */
function isAnnounced(body: Record<string, unknown>): boolean {
    const { outcome, release, warnings } = body

    return (
        isText(outcome) &&
        isRecord(release) &&
        ['id', 'tag', 'type', 'version', 'status'].every((key) => isText(release[key])) &&
        typeof release.revision === 'number' &&
        Array.isArray(warnings) &&
        warnings.every((warning) => isRecord(warning) && isText(warning.message))
    )
}

export async function announceRelease(
    target: GrantTarget,
    announcement: ReleaseAnnouncement,
    fetch: FetchLike = globalThis.fetch
): Promise<AnnouncedRelease> {
    const url = `${grantBaseUrl(target.baseUrl)}${API_BASE_PATH}/projects/${encodeURIComponent(target.project)}/releases`
    const { status, body } = await postJson(url, target.token, announcement, fetch, {
        tokenCode: 'usage',
        tokenFix: 'Set GRANT_TOKEN to the token exactly as Grant showed it.',
        url: 'GRANT_URL'
    })

    if (!isAnnounced(body)) {
        // A proxy or a sign-in page answered instead of Grant.
        throw new GrantApiError(
            status,
            'unexpected_response',
            `${target.baseUrl} answered HTTP ${status} but not as Grant does. Check that GRANT_URL reaches Grant directly.`
        )
    }

    return body as unknown as AnnouncedRelease
}
