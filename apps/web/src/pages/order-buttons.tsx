// SPDX-License-Identifier: Apache-2.0
// The two buttons that move a row of a list whose order decides things, and where the keyboard goes then.

import { DownIcon, UpIcon } from '@grantgate/ui'
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** Where the keyboard goes once the page is drawn again, what it was on having moved or gone. */
export function useFocusNext() {
    const wanted = useRef<(() => HTMLElement | null | undefined) | null>(null)

    useEffect(() => {
        const next = wanted.current
        wanted.current = null
        next?.()?.focus()
    })

    return (next: () => HTMLElement | null | undefined) => {
        wanted.current = next
    }
}

/**
 * Keeps the keyboard on a row that has moved and says where it is now: `status` is to be drawn, always, for
 * what is written in it to be read out.
 */
export function useOrder(list: RefObject<HTMLElement | null>) {
    const { t } = useTranslation()
    const [said, setSaid] = useState<{ name: string; position: number } | null>(null)
    const focusNext = useFocusNext()

    return {
        focusNext,
        status: (
            <p role="status" className="sr-only">
                {said && t('order.moved', said)}
            </p>
        ) as ReactNode,
        /** `position` is the one it has moved to, counted from 1. */
        moved(key: string, way: -1 | 1, name: string, position: number) {
            focusNext(() => {
                const row = list.current?.querySelector(`[data-key="${key}"]`)
                const [up, down] = row?.querySelectorAll<HTMLButtonElement>('.orderbtns button') ?? []
                const [pressed, other] = way < 0 ? [up, down] : [down, up]
                // At an end the one pressed is off, and takes no focus.
                return pressed?.disabled ? other : pressed
            })
            setSaid({ name, position })
        }
    }
}

export function OrderButtons({
    name,
    first,
    last,
    onMove
}: {
    /** Of the row, for each button to be told from those of others. */
    name: string
    first: boolean
    last: boolean
    onMove: (way: -1 | 1) => void
}) {
    const { t } = useTranslation()

    return (
        <span className="orderbtns edits">
            <button
                type="button"
                className="iconbtn"
                aria-label={t('order.up', { name })}
                disabled={first}
                onClick={() => onMove(-1)}
            >
                <UpIcon />
            </button>
            <button
                type="button"
                className="iconbtn"
                aria-label={t('order.down', { name })}
                disabled={last}
                onClick={() => onMove(1)}
            >
                <DownIcon />
            </button>
        </span>
    )
}
