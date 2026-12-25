// SPDX-License-Identifier: Apache-2.0
// What can come in by a detection source of a release type (.plan/03 §7.2). Publishing's warnings, the hint of
// a refused announcement and the older release route ask the same thing here.

/** A detection source, whether or not the document it was read from has been parsed. */
export interface WrittenSource {
    kind?: unknown
    source?: unknown
    workflow?: unknown
}

/** The source kinds that something sends today: an announcement is `api`, a release made by hand `manual`. */
export type SentKind = 'api' | 'manual'

export const isSentKind = (kind: unknown): kind is SentKind => kind === 'api' || kind === 'manual'

/**
 * What a source names besides its kind. Matching asks for each of them, and neither an announcement nor a
 * release made by hand names any, so an `api` or `manual` source that has one takes nothing.
 */
export const unsentFields = (source: WrittenSource) =>
    (['source', 'workflow'] as const).filter((field) => source[field] !== undefined)

/** What to take off a source of `kind` so that it takes what is sent: what the first such source names. */
export function narrowedFields(sources: readonly WrittenSource[], kind: SentKind) {
    const there = sources.find((source) => source.kind === kind && unsentFields(source).length > 0)

    return there ? unsentFields(there) : []
}

/** Whether an announcement (`api`), or a release made by hand (`manual`), can come in by this source. */
export const takesSent = (source: WrittenSource, kind: SentKind) =>
    source.kind === kind && unsentFields(source).length === 0
