// SPDX-License-Identifier: Apache-2.0
// The drawer that says what a thing is for (04 §3.5): beside the page on a wide screen, a sheet at the foot
// of a small one. It is no dialog, so the page is edited with it open. Asked from a modal dialog, it is drawn
// inside that dialog, where it can be pressed.

import { ArrowIcon, CloseIcon, ErrorIcon } from '@grantgate/ui'
import { useLocation } from '@tanstack/react-router'
import { Fragment, type ReactNode, useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { Block, HelpTexts, Inline } from './help-markdown.ts'
import {
    backHelp,
    closeHelp,
    followHelp,
    helpHost,
    isHelpOpen,
    leaveHelp,
    linkHelp,
    type OpenHelp,
    openHelp,
    setFollowing,
    useFollowing,
    useHelp
} from './help-state.ts'
import { useHelpTexts } from './help-texts.ts'
import { useLocale } from './i18n.ts'
import { usesCommand } from './palette-launcher.tsx'

export function HelpPanel() {
    const open = useHelp()
    const pathname = useLocation({ select: (location) => location.pathname })

    // What was asked of one page says nothing of the next.
    // biome-ignore lint/correctness/useExhaustiveDependencies: the address is what closes it
    useEffect(() => () => leaveHelp(), [pathname])

    useEffect(() => {
        // The shortcut (04 §18.1): what types `/`, and the key in its place where that types no Latin
        // character, as on a Thai keyboard. On others it is `-` or `z`, which zoom out and undo.
        const isSlash = ({ key, code }: KeyboardEvent) =>
            key === '/' ||
            (code === 'Slash' && [...key].length === 1 && !/[\p{ASCII}\p{Script=Latin}]/u.test(key))
        const onKey = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing) return

            if (event.key === 'Escape') {
                const at = event.target as Element
                // From the drawer or from where it belongs, not from a dialog over it.
                const host = at.closest?.('dialog') ?? null
                if (!isHelpOpen() || !(at.closest?.('.helppanel') || host === helpHost())) return
                // A menu opened since is what Escape closes, which the browser does if left to it.
                if (document.querySelector('[popover]:popover-open')) return

                // In a dialog, the dialog stays: Escape closes what was opened last.
                event.preventDefault()
                closeHelp()
                return
            }
            if (!(event.metaKey || event.ctrlKey) || event.altKey) return
            if (!isSlash(event) || (event.shiftKey && event.key !== '/')) return

            const from = document.activeElement === document.body ? null : document.activeElement
            const dialog = from?.closest('dialog') ?? null
            // It closes what is where the focus is. Behind a dialog nobody sees it: it is opened here.
            if (isHelpOpen() && helpHost() === dialog) {
                event.preventDefault()
                closeHelp()
                return
            }
            // Within a dialog only what that dialog says of itself: the page behind it cannot be read.
            const area = from?.closest('[data-help]') ?? document.querySelector('main [data-help]')
            if (!area || (dialog && !dialog.contains(area) && !area.contains(dialog))) return

            event.preventDefault()
            openHelp(area.getAttribute('data-help') as string, from as HTMLElement | null)
        }

        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
    }, [])

    return open ? createPortal(<Panel open={open} />, open.host ?? document.body) : null
}

/** The focus is moved once for each time a text is asked for, also where the drawer is drawn anew. */
let moved = 0

/** What the box lies under is scrolled into sight: the drawer never covers what is being edited. */
function clearOf(panel: HTMLElement, box: Element) {
    if (!box.isConnected || panel.contains(box)) return

    const over = panel.getBoundingClientRect()
    const under = box.getBoundingClientRect()
    const covered =
        under.bottom > over.top &&
        under.top < over.bottom &&
        under.right > over.left &&
        under.left < over.right
    if (covered) box.scrollIntoView({ block: 'center' })
}

function Panel({ open }: { open: OpenHelp }) {
    const { t } = useTranslation('build')
    const locale = useLocale()
    const following = useFollowing()
    const { texts, retry } = useHelpTexts(locale)
    const panel = useRef<HTMLElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const headingId = useId()
    const topic = open.trail.at(-1) as string
    const loaded = typeof texts === 'object' ? texts : undefined
    const text = loaded?.[topic]

    useEffect(() => {
        // Not for what is back from under a dialog either: that was asked for before.
        if (open.asked <= moved) return

        moved = open.asked
        heading.current?.focus()
        if (open.opener && panel.current) clearOf(panel.current, open.opener)
    }, [open.asked, open.opener])

    useEffect(() => {
        const onFocus = (event: FocusEvent) => {
            const at = event.target as Element
            if (!panel.current || panel.current.contains(at)) return

            // A `?` says what it opens by being pressed, which the focus it takes first must not.
            const area = following && !at.closest('.helpbtn') ? at.closest('[data-help]') : null
            // In a dialog only a part of it: the page's, around it, is not what is being edited. A press on
            // words leaves the focus on the dialog itself.
            const within = at.closest('dialog')
            if (area && (!within || within.contains(area)))
                followHelp(area.getAttribute('data-help') as string, at)
            if (at.closest('dialog') === helpHost()) clearOf(panel.current, at)
        }

        document.addEventListener('focusin', onFocus)
        return () => document.removeEventListener('focusin', onFocus)
    }, [following])

    return (
        <aside ref={panel} className="helppanel" aria-labelledby={headingId}>
            <header className="helppanel__head">
                {open.trail.length > 1 && (
                    <button
                        type="button"
                        className="iconbtn helppanel__back"
                        aria-label={t('help.back')}
                        onClick={backHelp}
                    >
                        <ArrowIcon />
                    </button>
                )}
                <h2 className="h" id={headingId} ref={heading} tabIndex={-1}>
                    {text?.title ?? t('help.title')}
                </h2>
                <button type="button" className="iconbtn" aria-label={t('help.close')} onClick={closeHelp}>
                    <CloseIcon />
                </button>
            </header>
            {/* A text that changes under a focus that stays is said; one that was asked for is read anyway. */}
            <p className="sr-only" aria-live="polite">
                {open.followed ? text?.title : ''}
            </p>
            <div className="helppanel__body" key={topic}>
                {text && loaded ? (
                    <Text texts={loaded} topic={topic} />
                ) : loaded ? (
                    <p className="soft">{t('help.missing')}</p>
                ) : texts === undefined ? (
                    <p className="soft">{t('help.loading')}</p>
                ) : (
                    <>
                        <p role="alert" className="fault">
                            <ErrorIcon />
                            <span>{t('help.failed')}</span>
                        </p>
                        <button
                            type="button"
                            className="underline"
                            onClick={() => {
                                // The button goes with the press: the focus is not left to the body.
                                heading.current?.focus()
                                retry()
                            }}
                        >
                            {t('help.tryAgain')}
                        </button>
                    </>
                )}
            </div>
            <footer className="helppanel__foot">
                <label className="check">
                    <input
                        type="checkbox"
                        checked={following}
                        onChange={(event) => setFollowing(event.target.checked)}
                    />
                    {t('help.follow')}
                </label>
                <p className="help">{t('help.keys', { keys: usesCommand() ? '⌘ /' : 'Ctrl /' })}</p>
            </footer>
        </aside>
    )
}

function Text({ texts, topic }: { texts: HelpTexts; topic: string }) {
    const { t } = useTranslation('build')
    const text = texts[topic] as HelpTexts[string]
    const related = text.related.filter((key) => texts[key])

    return (
        <>
            <p className="lede">{text.summary}</p>
            {text.body.map((block, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text, in their order
                <Fragment key={at}>{drawn(block)}</Fragment>
            ))}
            {related.length > 0 && (
                <nav className="helppanel__related" aria-label={t('help.related')}>
                    <h3 className="label">{t('help.related')}</h3>
                    <ul>
                        {related.map((key) => (
                            <li key={key}>
                                <button type="button" className="helplink" onClick={() => linkHelp(key)}>
                                    {texts[key]?.title}
                                </button>
                            </li>
                        ))}
                    </ul>
                </nav>
            )}
        </>
    )
}

function drawn(block: Block): ReactNode {
    if ('p' in block) return <p>{words(block.p)}</p>
    if ('code' in block) {
        return (
            <pre>
                <code>{block.code}</code>
            </pre>
        )
    }
    const List = block.numbered ? 'ol' : 'ul'

    return (
        <List>
            {block.list.map((item, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the items of one list, in their order
                <li key={at}>{words(item)}</li>
            ))}
        </List>
    )
}

const words = (parts: Inline[]): ReactNode =>
    parts.map((part, at) => {
        const key = at
        if (typeof part === 'string') return <Fragment key={key}>{part}</Fragment>
        if ('code' in part) return <code key={key}>{part.code}</code>
        if ('bold' in part) return <strong key={key}>{words(part.bold)}</strong>

        return (
            <button key={key} type="button" className="helplink" onClick={() => linkHelp(part.to)}>
                {words(part.words)}
            </button>
        )
    })
