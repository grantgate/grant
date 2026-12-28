// SPDX-License-Identifier: Apache-2.0
// The menu of a phone: a modal dialog, so the browser holds the focus in it and closes it with Escape.

import { CloseIcon, MenuIcon } from '@grantgate/ui'
import { useLocation } from '@tanstack/react-router'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export function PhoneMenu({ children }: { children: ReactNode }) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    const button = useRef<HTMLButtonElement>(null)
    const dialog = useRef<HTMLDialogElement>(null)
    const pathname = useLocation({ select: (location) => location.pathname })

    // Closed once somewhere else, however that came about.
    // biome-ignore lint/correctness/useExhaustiveDependencies: the address is what closes it
    useEffect(() => setOpen(false), [pathname])

    useEffect(() => {
        if (!open) return dialog.current?.close()

        dialog.current?.showModal()
        // A wide window has the menu beside the page: a dialog left open there would hold the page still.
        const wide = window.matchMedia('(min-width: 48rem)')
        const close = () => wide.matches && setOpen(false)
        wide.addEventListener('change', close)

        return () => wide.removeEventListener('change', close)
    }, [open])

    return (
        <>
            <button
                ref={button}
                type="button"
                className="iconbtn top__menu"
                aria-label={t('menu.open')}
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen(true)}
            >
                <MenuIcon />
            </button>
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: a key on a link clicks it */}
            <dialog
                ref={dialog}
                className="drawer"
                aria-label={t('menu.name')}
                onClose={() => {
                    setOpen(false)
                    button.current?.focus()
                }}
                // A link to the page that is shown changes no address.
                onClick={(event) => (event.target as Element).closest('a') && setOpen(false)}
            >
                {open && (
                    <>
                        <button
                            type="button"
                            className="iconbtn drawer__close"
                            aria-label={t('menu.close')}
                            onClick={() => setOpen(false)}
                        >
                            <CloseIcon />
                        </button>
                        {children}
                    </>
                )}
            </dialog>
        </>
    )
}
