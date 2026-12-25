// SPDX-License-Identifier: Apache-2.0
// What a run keeps of its release (`run.release_snapshot`): a later build overwrites the release's row, and the
// run's card still says what was run. Only what a card shows, as a card may show it (`card-values.ts`): not a
// field the release type hides from cards, and never a value as it was announced, so routes are not judged by
// it.
//
// Keys may be added: a reader takes those it knows, and one a run was made without is absent. `v` changes only
// when an old reader would read a snapshot wrong.

import { CARD_LIMITS } from '@grantgate/card-model'
import type { ReleaseType } from '@grantgate/config-model'
import { cardLink, cardText, cardValue } from './card-values.ts'
import type { ReleaseRecord } from './ports.ts'
import type { ReleaseAuthor } from './release-authors.ts'
import type { KeptChange } from './release-changes.ts'
import type { FieldValue } from './release-type.ts'

const LINKS = ['url', 'buildUrl'] as const
type Link = (typeof LINKS)[number]

/** Of a change, what a card shows of one. */
export type RunChange = Pick<KeptChange, 'sha' | 'message' | 'authorName' | 'prNumber' | 'issueKeys'>

export interface RunReleaseSnapshot {
    v: 1
    commitSha: string | null
    ref: string | null
    url: string | null
    buildUrl?: string | null
    fields: Record<string, FieldValue>
    authors?: ReleaseAuthor[]
    /** Newest first, at most as many as a card can list. */
    changes?: RunChange[]
    /** How many there were, listed or not: absent only where `changes` is. */
    changesCount?: number
    /** The links the release had and a card may not carry, so that it can be said: absent when none. */
    linksWithheld?: Link[]
}

/**
 * The most a run keeps. Past it the oldest changes are left out first, and fields only when they do not fit
 * even alone, the largest first: the card goes without what was left out.
 */
export const MAX_RUN_SNAPSHOT_CHARS = 64 * 1024

export function runReleaseSnapshot(
    release: Pick<
        ReleaseRecord,
        'commitSha' | 'ref' | 'url' | 'buildUrl' | 'fields' | 'authors' | 'changes' | 'changesCount'
    >,
    type: ReleaseType | undefined
): RunReleaseSnapshot {
    const shown = (type?.fields ?? []).filter(
        (field) => field.showOnCard && Object.hasOwn(release.fields, field.key)
    )

    const links = { url: cardLink(release.url), buildUrl: cardLink(release.buildUrl) }
    const linksWithheld = LINKS.filter((name) => release[name] && !links[name])

    return {
        v: 1,
        commitSha: release.commitSha,
        ref: release.ref === null ? null : cardText(release.ref),
        ...links,
        ...(linksWithheld.length > 0 && { linksWithheld }),
        fields: Object.fromEntries(
            shown.map((field) => [field.key, cardValue(release.fields[field.key] as FieldValue)])
        ),
        authors: release.authors.map(({ name, login, commits }) => ({
            name: cardText(name),
            login: login === null ? null : cardText(login),
            commits
        })),
        changes: release.changes
            .slice(0, CARD_LIMITS.listItemsMax)
            .map(({ sha, message, authorName, prNumber, issueKeys }) => ({
                sha,
                message: cardText(message),
                authorName: authorName === null ? null : cardText(authorName),
                prNumber,
                issueKeys: issueKeys.map(cardText)
            })),
        changesCount: release.changesCount
    }
}

const textOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string'

const isAuthors = (value: unknown): value is ReleaseAuthor[] =>
    Array.isArray(value) &&
    value.every((entry) => {
        const { name, login, commits } = (entry ?? {}) as Partial<Record<keyof ReleaseAuthor, unknown>>

        return typeof name === 'string' && textOrNull(login) && typeof commits === 'number'
    })

const isChanges = (value: unknown): value is RunChange[] =>
    Array.isArray(value) &&
    value.every((entry) => {
        const { sha, message, authorName, prNumber, issueKeys } = (entry ?? {}) as Partial<
            Record<keyof RunChange, unknown>
        >

        return (
            typeof sha === 'string' &&
            typeof message === 'string' &&
            textOrNull(authorName) &&
            (prNumber === null || typeof prNumber === 'number') &&
            Array.isArray(issueKeys) &&
            issueKeys.every((key) => typeof key === 'string')
        )
    })

/** A stored snapshot, as text or already parsed; null for none, and for what is not one. */
export function readRunReleaseSnapshot(stored: unknown): RunReleaseSnapshot | null {
    let value = stored

    if (typeof value === 'string') {
        try {
            value = JSON.parse(value)
        } catch {
            return null
        }
    }

    if (typeof value !== 'object' || value === null) return null
    const { v, commitSha, ref, url, buildUrl, fields, authors, changes, changesCount, linksWithheld } =
        value as Partial<Record<keyof RunReleaseSnapshot, unknown>>

    if (v !== 1 || !textOrNull(commitSha) || !textOrNull(ref) || !textOrNull(url)) return null
    if (buildUrl !== undefined && !textOrNull(buildUrl)) return null
    if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return null
    if (authors !== undefined && !isAuthors(authors)) return null
    const isLinks = Array.isArray(linksWithheld) && linksWithheld.every((name) => LINKS.includes(name))
    if (linksWithheld !== undefined && !isLinks) return null
    // A list is kept with how long it was, or neither is.
    const listed = changes !== undefined || changesCount !== undefined
    if (listed && !(isChanges(changes) && typeof changesCount === 'number')) return null

    return {
        v,
        commitSha,
        ref,
        url,
        ...(buildUrl !== undefined && { buildUrl }),
        fields: fields as Record<string, FieldValue>,
        ...(authors !== undefined && { authors }),
        ...(listed && { changes: changes as RunChange[], changesCount: changesCount as number }),
        ...(linksWithheld !== undefined && { linksWithheld: linksWithheld as Link[] })
    }
}

/**
 * Whether a snapshot holds what stands at a name of one build within the `release` namespace, such as `url`,
 * `commit.sha` or `fields.image`. A field it does not have may be one its cards hide, or one left out for
 * size, and `fields` taken whole may lack such a one: neither is held. A list of changes that was cut short
 * holds what stands at a place within it, and not the list as a whole.
 */
export function snapshotHolds(snapshot: RunReleaseSnapshot, [part, key]: ReadonlyArray<string | number>) {
    const { fields, authors, buildUrl, changes, changesCount, linksWithheld } = snapshot

    if (part === 'fields') return key !== undefined && Object.hasOwn(fields, key)
    if (part === 'authors') return authors !== undefined
    if (part === 'url') return !linksWithheld?.includes(part)
    if (part === 'buildUrl') return buildUrl !== undefined && !linksWithheld?.includes(part)
    if (part === 'changesTruncated') return changesCount !== undefined
    if (part === 'changes') {
        if (changes === undefined) return false

        return changesCount === changes.length || (typeof key === 'number' && key < changes.length)
    }

    return part === 'commit'
}

/** The text of a snapshot that is within what a run keeps. */
function fitted({ changes, ...snapshot }: RunReleaseSnapshot): string {
    const listed = changes && { changes: [] as RunChange[] }
    const kept = { ...snapshot, fields: { ...snapshot.fields } }
    const largest = Object.entries(kept.fields)
        .map(([key, value]) => ({ key, size: JSON.stringify([key, value]).length }))
        .sort((left, right) => right.size - left.size)
    let text = JSON.stringify({ ...kept, ...listed })

    for (const { key } of largest) {
        if (text.length <= MAX_RUN_SNAPSHOT_CHARS) break
        delete kept.fields[key]
        text = JSON.stringify({ ...kept, ...listed })
    }
    if (!changes) return text

    // Each takes its own length and a comma, of what the rest leaves.
    let room = MAX_RUN_SNAPSHOT_CHARS - text.length
    const over = changes.findIndex((change) => {
        room -= JSON.stringify(change).length + 1
        return room < 0
    })

    return JSON.stringify({ ...kept, changes: over < 0 ? changes : changes.slice(0, over) })
}

/**
 * As it is stored. SQLite and D1 check nothing about that column, so the stores write it through here, which
 * takes only a snapshot and keeps only its own keys.
 */
export function runReleaseSnapshotText(snapshot: RunReleaseSnapshot): string {
    const own = readRunReleaseSnapshot(snapshot)
    if (!own) throw new TypeError('A run’s release snapshot is not one Grant can read back.')

    return fitted(own)
}
