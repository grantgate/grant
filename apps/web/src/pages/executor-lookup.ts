// SPDX-License-Identifier: Apache-2.0
// What a connection offers to choose from, suggested under a box. It only suggests: whatever is typed is
// taken, and nothing here judges it.

import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ExecutorSettingView } from '../api.ts'
import { member, same } from '../draft-document.ts'
import { whyText } from '../error-text.ts'
import { shownWords } from '../server-words.ts'
import { useBuilder } from './configure.tsx'

/** One list of a connection, and what it is of. */
export interface Ask {
    connection: string
    resource: string
    params: Record<string, string>
}

/**
 * What to ask `connection` for one `lookup`, where what says what the list is of is known. `standing` gives what
 * a setting of the executor stands at, written or given by a source.
 */
export function askOf(
    lookup: ExecutorSettingView['lookup'],
    settings: readonly ExecutorSettingView[],
    standing: (other: ExecutorSettingView) => unknown,
    connection: string | undefined
): Ask | undefined {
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

/** How a list is kept: not read again for a return to the tab or to the network, as that is for nobody. */
const SPARINGLY = { staleTime: 60_000, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false }

function useReading(ask: Ask | undefined) {
    const { client, organization, project } = useBuilder()

    return {
        key: ['lookup', organization, project, ask],
        read: (q?: string) => {
            const { connection, resource, params } = ask as Ask
            return client.lookup(connection, resource, { ...params, project, ...(q && { q }) })
        }
    }
}

/** Whether a blur is the window being left: the box keeps the focus, and nothing is to be read again for it. */
export const windowLeft = () => !window.document.hasFocus()

/** A list, read while `reached`: reaching it again reads one that failed or has grown old. */
export function useList(ask: Ask | undefined, reached: boolean) {
    const { key, read } = useReading(ask)

    return useQuery({
        ...SPARINGLY,
        queryKey: key,
        queryFn: () => read(),
        enabled: reached && ask !== undefined
    })
}

/** What a failed read says, with what to do about it. */
export const reasonOf = (error: Error | null) => error && whyText(error)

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
 */
export function useSuggestions(ask: Ask | undefined, typed: string) {
    const { t } = useTranslation('build')
    const [focused, setFocused] = useState(false)
    const whole = useList(ask, focused)
    const { key, read } = useReading(ask)
    // A list that is not whole is narrowed by the server, which asks the provider nothing more for it.
    const q = useSettled(typed.slice(0, 100))
    const narrow = whole.data?.incomplete === true && q !== '' && !q.includes('{{')
    const narrowed = useQuery({
        ...SPARINGLY,
        queryKey: [...key, q],
        queryFn: () => read(q),
        enabled: focused && narrow,
        // The last one stays while the next is read, though not another list's.
        placeholderData: (before, was) => (same(was?.queryKey.slice(0, key.length), key) ? before : undefined)
    })
    const data = (narrow && narrowed.data) || whole.data
    const why = reasonOf((narrow && narrowed.error) || whole.error)

    return {
        items: data?.items ?? [],
        /** Why the list is not there, or not whole. */
        note: why
            ? `${t(data?.items.length ? 'mapping.listCouldNotRead' : 'mapping.noSuggestions')} ${why}`
            : data?.unusable
              ? shownWords(data.unusableWords, 'message', data.unusable).text
              : data?.incomplete
                ? t('mapping.notAllSuggested')
                : undefined,
        focus: () => setFocused(true),
        blur: () => {
            if (!windowLeft()) setFocused(false)
        }
    }
}
