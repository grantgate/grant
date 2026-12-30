// SPDX-License-Identifier: Apache-2.0
// What a narrow window does to a page that sideways scrolling does not show: text cut off, a word broken in
// two, a box too narrow to show what is chosen. These run in the page, so each stands by itself.

export interface Cramped {
    target: string
    summary: string
}

export function cramped(): Cramped[] {
    const found: Cramped[] = []
    const name = (element: Element) => [element.tagName.toLowerCase(), ...element.classList].join('.')
    const tell = (element: Element, summary: string) => found.push({ target: name(element), summary })
    const root = document.querySelector('dialog[open]') ?? document.body
    // Kept for who cannot see the page: a column head of a table turned into cards, and what is for them alone.
    const unseen = (element: Element) => element.closest('.sr, .sr-only, thead') !== null

    for (const element of root.querySelectorAll<HTMLElement>('*')) {
        if (element.clientWidth <= 1 || unseen(element)) continue
        const { overflowX } = getComputedStyle(element)
        const hides = overflowX === 'hidden' || overflowX === 'clip'
        const field = element.matches('input, select, textarea')
        if (hides && !field && element.scrollWidth > element.clientWidth + 1) {
            tell(element, `Its text is cut off: ${element.textContent?.trim().slice(0, 40)}`)
        }
        if (element.matches('select') && element.clientWidth < 90) {
            tell(element, `${element.clientWidth} px is too narrow to read what is chosen`)
        }
        const { maxHeight } = getComputedStyle(element)
        const list = maxHeight !== 'none' && (overflowX === 'auto' || overflowX === 'scroll')
        if (list && !field && element.scrollWidth > element.clientWidth + 1) {
            tell(element, 'A list made to scroll down scrolls sideways too')
        }
        if (element.matches('textarea[rows="1"]') && element.scrollHeight > element.clientHeight + 2) {
            tell(element, 'A second line of it is hidden')
        }
    }

    // A short word on two lines has less room than it is wide. Longer ones may be names, which give way.
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const holder = node.parentElement
        if (!holder || unseen(holder) || holder.closest('textarea, option, code, pre')) continue
        for (const word of (node.textContent ?? '').matchAll(/(?<!\S)[A-Za-z]{2,12}(?!\S)/g)) {
            range.setStart(node, word.index)
            range.setEnd(node, word.index + word[0].length)
            if (new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1) {
                tell(holder, `The word "${word[0]}" is broken over two lines`)
            }
        }
    }

    return found
}
