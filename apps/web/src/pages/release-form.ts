// SPDX-License-Identifier: Apache-2.0
// What the form that creates a release asks for, read from the published configuration, what it sends, and
// whether this person can send it at all.

import { takesSent } from '@grantgate/config-model'
import type { Words } from '@grantgate/words'
import { useQuery } from '@tanstack/react-query'
import type { CreatedRelease, PublishedConfig } from '../api.ts'
import type { PinnedOrganization } from '../org-gate.tsx'
import { useProjectPermissions } from '../project-access.ts'

/** What the release's page is told of the send that led to it. */
export interface Created {
    releaseId: string
    tag: string
    outcome: CreatedRelease['outcome']
    warnings: CreatedRelease['warnings']
}

declare module '@tanstack/react-router' {
    interface HistoryState {
        created?: Created
    }
}

export interface FormField {
    key: string
    label: string
    type: string
    required: boolean
    options: string[]
    /** The server tries to fill it when it is left empty. */
    hasDefault: boolean
}

export interface FormType {
    id: string
    name: string
    /** The type's tag pattern, as written. */
    pattern: string | null
    syntax: 'glob' | 'regex'
    fields: FormField[]
}

const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {}
const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : [])
const text = (value: unknown) => (typeof value === 'string' ? value : '')

/** The release types that take a release made by hand, in their order. */
export function typesTakingManual(config: PublishedConfig): FormType[] {
    return list(config.document.releaseTypes)
        .filter((type) => list(record(type.detection).sources).some((source) => takesSent(source, 'manual')))
        .map((type) => {
            const pattern = record(record(type.matching).tagPattern)

            return {
                id: text(type.id),
                name: text(type.name) || text(type.id),
                pattern: text(pattern.value) || null,
                syntax: pattern.syntax === 'regex' ? ('regex' as const) : ('glob' as const),
                fields: list(type.fields).map((field) => ({
                    key: text(field.key),
                    label: text(field.label) || text(field.key),
                    type: text(field.type) || 'text',
                    required: field.required === true,
                    options: Array.isArray(field.options)
                        ? field.options.filter((o) => typeof o === 'string')
                        : [],
                    hasDefault: text(field.default) !== ''
                }))
            }
        })
}

/** `+07:00`: the reader's offset at a local time such as `2026-12-26T10:30`, or now when there is none. */
export function offsetAt(local: string) {
    const at = new Date(local)
    const minutes = -(Number.isNaN(at.getTime()) ? new Date() : at).getTimezoneOffset()
    const two = (value: number) => String(value).padStart(2, '0')

    return `${minutes < 0 ? '-' : '+'}${two(Math.floor(Math.abs(minutes) / 60))}:${two(Math.abs(minutes) % 60)}`
}

/** A local time the clocks skip, as they do for an hour in spring in many places, names no instant. */
function skipped(local: string) {
    const typed = /T(\d\d):(\d\d)/.exec(local)
    const at = new Date(local)

    // The Date moves such a time on, so that it no longer reads as typed.
    return typed !== null && (at.getHours() !== Number(typed[1]) || at.getMinutes() !== Number(typed[2]))
}

/** What a `datetime-local` control holds, as the instant it names where the reader is. */
const instant = (local: string) => `${/T\d\d:\d\d$/.test(local) ? `${local}:00` : local}${offsetAt(local)}`

/** A field fault kept as its kind, so a language switch re-translates it. */
export type FieldMistake =
    | {
          key:
              | 'releases.fieldSkippedTime'
              | 'releases.fieldNullJson'
              | 'releases.fieldBadJson'
              | 'releases.fieldRequired'
          label: string
      }
    | { key: 'text'; text: string; words?: Words | undefined }

/**
 * The fields as they are sent, from what was typed by key: one left empty is not sent, so that the server
 * applies its default. `mistakes` are those this page can tell before sending.
 */
export function fieldsToSend(type: FormType, typed: ReadonlyMap<string, string>) {
    const fields: Array<[string, unknown]> = []
    const mistakes: Record<string, FieldMistake> = {}

    for (const field of type.fields) {
        const raw = typed.get(field.key) ?? ''
        // Spaces around a text are part of it; around anything else they are a slip of the paste.
        const value = field.type === 'text' || field.type === 'enum' ? raw : raw.trim()

        if (value === '') continue

        if (field.type === 'datetime' && skipped(value)) {
            mistakes[field.key] = { key: 'releases.fieldSkippedTime', label: field.label }
        } else if (field.type === 'json') {
            try {
                const read: unknown = JSON.parse(value)

                // Sent as null it would count as not given, which is not what typing it says.
                if (read === null) {
                    mistakes[field.key] = { key: 'releases.fieldNullJson', label: field.label }
                } else {
                    fields.push([field.key, read])
                }
            } catch {
                mistakes[field.key] = { key: 'releases.fieldBadJson', label: field.label }
            }
        } else {
            fields.push([field.key, field.type === 'datetime' ? instant(value) : value])
        }
    }

    return { fields: Object.fromEntries(fields), mistakes }
}

/**
 * What was typed, under `type key`, that still fits the types published since: a field that is there and of
 * the same kind, and of a choice an option it still has. What does not fit must not be sent unseen.
 */
export function stillFits(typed: ReadonlyMap<string, string>, before: FormType[], after: FormType[]) {
    const fieldOf = (types: FormType[], key: string) => {
        const [type, field] = key.split(' ')

        return types.find(({ id }) => id === type)?.fields.find((each) => each.key === field)
    }

    return new Map(
        [...typed].filter(([key, value]) => {
            const now = fieldOf(after, key)

            return (
                now !== undefined &&
                now.type === fieldOf(before, key)?.type &&
                (now.type !== 'enum' || now.options.includes(value))
            )
        })
    )
}

export type Blocked = 'forbidden' | 'archived' | 'unpublished' | 'no_type'

/**
 * Whether a release can be created here by this person, in the order the server refuses: their role, an
 * archived project, nothing published, and no release type that takes one made by hand.
 */
export function useCreating(project: string, organization: PinnedOrganization) {
    const { id: org, client, stopped } = organization
    const access = useProjectPermissions(project, organization)
    const projects = useQuery({ queryKey: ['projects', org], queryFn: client.projects, enabled: !stopped })
    const config = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project),
        enabled: !stopped
    })

    // What was read before stays when a later read fails.
    if (!access.permissions || !projects.data || config.data === undefined) {
        const unread = access.state === 'failed' || access.state === 'refused'

        return {
            ready: false as const,
            access,
            error: config.error,
            // A list that could not be read is said under the project's links, on every page of it.
            waiting: !unread && !config.error && !projects.error
        }
    }

    // The URL may hold the project's id, and ids compare without case.
    const found = projects.data.find((each) => each.slug === project || each.id === project.toLowerCase())
    const types = config.data ? typesTakingManual(config.data) : []
    const blocked: Blocked | null = !access.permissions.includes('release.create')
        ? 'forbidden'
        : found?.archived
          ? 'archived'
          : !config.data
            ? 'unpublished'
            : types.length === 0
              ? 'no_type'
              : null

    return {
        ready: true as const,
        access,
        blocked,
        types,
        /** What the project is asked for by: its name in the address can come to mean another one. */
        id: found?.id,
        slug: found?.slug ?? project,
        revisionId: config.data?.revisionId ?? null,
        /** Both were read on this visit, or failed to be: not only copies kept from an earlier one. */
        fresh: config.isFetchedAfterMount && projects.isFetchedAfterMount,
        /** The configuration could not be read again, so what is held may be of an older one. */
        error: config.error,
        asking: config.isFetching,
        again: () => void config.refetch()
    }
}
