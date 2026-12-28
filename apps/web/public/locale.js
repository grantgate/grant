// SPDX-License-Identifier: Apache-2.0
// Runs in the head, before the first paint: the language the dashboard will show. A choice kept in this browser
// wins; else the browser's own languages choose Thai or English, as i18n.ts does. A file and not an inline
// script, so that a strict Content-Security-Policy stays possible.
;(() => {
    let chosen

    try {
        const kept = localStorage.getItem('grant-locale')

        if (kept === 'en' || kept === 'th') chosen = kept
    } catch {
        // Storage may be blocked. The browser's languages then choose.
    }

    if (!chosen) {
        try {
            for (const language of [navigator.language, ...(navigator.languages ?? [])]) {
                const primary = String(language).toLowerCase().split(/[-_]/)[0]

                if (primary === 'en' || primary === 'th') {
                    chosen = primary
                    break
                }
            }
        } catch {
            // No languages to read: English stands.
        }
    }

    document.documentElement.lang = chosen ?? 'en'
})()
