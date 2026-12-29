// SPDX-License-Identifier: Apache-2.0
// What a new page does for those who cannot see that it is new: its tab says which it is, and the keyboard is
// not left with what was pressed to get there.

import { useEffect, useRef } from 'react'

const NAME = 'Grant'

/** Watches the page for as long as `look` has not said that it is done. */
function watch(look: () => boolean) {
    if (look()) return undefined
    const observer = new MutationObserver(() => look() && observer.disconnect())
    observer.observe(document.body, { childList: true, characterData: true, subtree: true })

    return () => observer.disconnect()
}

/**
 * The title of the tab is the page's own heading and its project, so that pages can be told apart
 * (WCAG 2.4.2). The heading changes as the page reads what it shows, and with the language.
 */
export function usePageTitle(project: string | undefined) {
    useEffect(
        () =>
            watch(() => {
                const heading = document.querySelector('main h1')?.textContent?.trim()
                const title = [heading, project, NAME].filter(Boolean).join(' · ')
                if (document.title !== title) document.title = title

                return false
            }),
        [project]
    )
}

/**
 * A page reached by pressing what is gone with the page before leaves the focus nowhere: it goes to the new
 * page's `main`, which may come only once its code has (WCAG 2.4.3). The focus that is still somewhere, as on
 * a link of the menu, stays there.
 */
export function useFocusOnArrival(path: string | undefined) {
    const last = useRef(path)

    useEffect(() => {
        const before = last.current
        last.current = path
        // The first page is where a browser starts by itself.
        if (before === undefined || before === path) return undefined

        return watch(() => {
            const main = document.getElementById('main')
            if (main && document.activeElement === document.body) main.focus()

            return main !== null
        })
    }, [path])
}
