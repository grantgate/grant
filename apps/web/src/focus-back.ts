// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from 'react'

/**
 * A fieldset that is off while its request runs drops the focus from what is in it (WCAG 2.4.3). It is given
 * back once the fieldset is on again, unless the reader has put it somewhere else meanwhile. Where what had it
 * is gone by then, as the button that confirmed a save is, the submit button of the returned form takes it.
 */
export function useFocusBack(off: boolean) {
    const form = useRef<HTMLFormElement>(null)
    const held = useRef<Element | null>(null)
    const was = useRef(off)

    // Read while rendering: once the page shows the fieldset off, the focus is gone.
    if (off && !was.current) held.current = document.activeElement

    useEffect(() => {
        was.current = off
        if (off) return

        const control = held.current
        held.current = null
        if (!control || document.activeElement !== document.body) return

        const back = control.isConnected
            ? control
            : [...(form.current?.elements ?? [])].find((each) => each.getAttribute('type') === 'submit')
        // A click on plain text leaves the focus on the body too: the page is not moved from what is read.
        if (back instanceof HTMLElement) back.focus({ preventScroll: true })
    }, [off])

    return form
}
