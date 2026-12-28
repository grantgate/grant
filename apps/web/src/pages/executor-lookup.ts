// SPDX-License-Identifier: Apache-2.0
// What a connection offers to choose from, suggested under a box. It only suggests: whatever is typed is
// taken, and nothing here judges it.

import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { ExecutorSettingView } from '../api.ts'
import { ApiError } from '../api.ts'
import { member, same } from '../draft-document.ts'
import { useBuilder } from './configure.tsx'

/** One list of a connection, and what it is of. */
export interface Ask {
    connection: string
    resource: string
    params: Record<string, string>
}

/**
 * What to ask `connection` for one setting, where what says what the list is of is known. `standing` gives what
 * a setting beside it stands at, written or given by a source.
 */
export function askOf(
    setting: ExecutorSettingView,
    settings: readonly ExecutorSettingView[],
    standing: (other: ExecutorSettingView) => unknown,
    connection: string | undefined
): Ask | undefined {
    const { lookup } = setting
    if (!lookup || !connection) return undefined

    const params: Record<string, string> = {}
    for (const [name, key] of Object.entries(lookup.params ?? {})) {
        const other = settings.find((each) => each.key === key)
        const value = other && standing(other)
        // A template is not known until a run.
        if (typeof value === 'string' && value !== '' && !value.includes('{{')) params[name] = value
        else if (member(other, 'required') === true) return undefined
    }

    return { connection, resource: lookup.resource, params }
}

/** `text` once it has stayed the same for a moment: not a request for every key. */
function useSettled(text: string) {
    const [settled, setSettled] = useState(text)
    useEffect(() => {
        const later = setTimeout(() => setSettled(text), 300)
        return () => clearTimeout(later)
    }, [text])

    return settled
}

/**
 * The suggestions for one box, which holds `typed`. Only the box that has the focus asks: typing in one box
 * changes what the lists of others are of, and those are read when they are reached, not for every key.
 * Reaching a box again reads a list that failed or has grown old; nothing else does, as the provider's limits
 * are the runs' too.
 */
export function useSuggestions(ask: Ask | undefined, typed: string) {
    const { client, organization, project } = useBuilder()
    const [focused, setFocused] = useState(false)
    const key = ['lookup', organization, project, ask]
    const read = (q?: string) => {
        const { connection, resource, params } = ask as Ask
        return client.lookup(connection, resource, { ...params, project, ...(q && { q }) })
    }
    const sparingly = {
        staleTime: 60_000,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false
    }
    const whole = useQuery({
        ...sparingly,
        queryKey: key,
        queryFn: () => read(),
        enabled: focused && ask !== undefined
    })
    // A list that is not whole is narrowed by the server, which asks the provider nothing more for it.
    const q = useSettled(typed.slice(0, 100))
    const narrow = whole.data?.incomplete === true && q !== '' && !q.includes('{{')
    const narrowed = useQuery({
        ...sparingly,
        queryKey: [...key, q],
        queryFn: () => read(q),
        enabled: focused && narrow,
        // The last one stays while the next is read, though not another list's.
        placeholderData: (before, was) => (same(was?.queryKey.slice(0, key.length), key) ? before : undefined)
    })
    const data = (narrow && narrowed.data) || whole.data
    const error = (narrow && narrowed.error) || whole.error
    const hint = error instanceof ApiError ? error.hint : undefined
    const why = error && `${error.message}${hint ? ` ${hint}` : ''}`

    return {
        items: data?.items ?? [],
        /** Why the list is not there, or not whole. */
        note: why
            ? `${data?.items.length ? 'The list could not be read again.' : 'No suggestions.'} ${why}`
            : (data?.unusable ??
              (data?.incomplete ? 'Not all are suggested: type it if it is not among them.' : undefined)),
        focus: () => setFocused(true),
        blur: () => setFocused(false)
    }
}
