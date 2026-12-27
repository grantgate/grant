// SPDX-License-Identifier: Apache-2.0
// Runs in the head, before the first paint: the theme a reader chose. Without one, the device decides. A file
// and not an inline script, so that a strict Content-Security-Policy stays possible.
;(() => {
    try {
        const theme = localStorage.getItem('grant-theme')

        if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme
    } catch {
        // Storage may be blocked. The device then decides.
    }
})()
