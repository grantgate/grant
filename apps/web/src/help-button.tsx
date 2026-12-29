// SPDX-License-Identifier: Apache-2.0
// The `?` beside a heading or a box. It is no <button>: one inside a disabled fieldset cannot be pressed,
// and someone who may only look reads what a thing is for too.

import { HelpIcon } from '@grantgate/ui'
import { type ReactNode, useId, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { closeHelp, openHelp, useHelp } from './help-state.ts'
import type { HelpTopic } from './help-topics.ts'

/**
 * Where the last line of a box's words ends, told to the style sheet, which stands the `?` there. A box with
 * no words drawn (folded away, or in a dialog that is closed) keeps its `?` in a column beside it.
 */
function standAfterWords(box: HTMLElement) {
    const words = box.firstElementChild?.querySelector('label, legend')
    const range = document.createRange()
    if (words) range.selectNodeContents(words)
    const line = words && [...range.getClientRects()].filter((each) => each.width > 0).at(-1)
    box.classList.toggle('helpbox--after', !!line)
    if (!line) return

    const frame = box.getBoundingClientRect()
    box.style.setProperty('--help-x', `${line.right - frame.left}px`)
    box.style.setProperty('--help-y', `${line.top + line.height / 2 - frame.top}px`)
}

/** A box people stumble over, with its `?` after its words: the shortcut finds the text from the box too. */
export function HelpBox({ topic, name, children }: { topic: HelpTopic; name: string; children: ReactNode }) {
    const box = useRef<HTMLDivElement>(null)

    // On every draw, as the words may have changed; and when the box does: a narrower page, a fold opened.
    useLayoutEffect(() => {
        if (box.current) standAfterWords(box.current)
    })
    useLayoutEffect(() => {
        const at = box.current
        if (!at) return

        const sizes = new ResizeObserver(() => standAfterWords(at))
        sizes.observe(at)
        // The words are wider or narrower once their letters have come.
        void document.fonts?.ready.then(() => standAfterWords(at))

        return () => sizes.disconnect()
    }, [])

    return (
        <div className="helpbox" data-help={topic} ref={box}>
            <div>{children}</div>
            <HelpButton topic={topic} name={name} />
        </div>
    )
}

export function HelpButton({ topic, name }: { topic: HelpTopic; name: string }) {
    const { t } = useTranslation('build')
    const open = useHelp()
    const id = useId()
    const shown = open?.opener?.id === id && open.trail.at(-1) === topic
    const press = (at: HTMLElement) => (shown ? closeHelp() : openHelp(topic, at))

    return (
        // biome-ignore lint/a11y/useSemanticElements: see above
        <span
            id={id}
            role="button"
            tabIndex={0}
            className="iconbtn helpbtn"
            aria-label={t('help.about', { name })}
            aria-expanded={shown}
            onClick={(event) => press(event.currentTarget)}
            onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return

                event.preventDefault()
                if (!event.repeat) press(event.currentTarget)
            }}
        >
            <HelpIcon />
        </span>
    )
}
