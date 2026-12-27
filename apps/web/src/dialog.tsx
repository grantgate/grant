// SPDX-License-Identifier: Apache-2.0
// A question over the page: a modal dialog, so the browser holds the focus in it and closes it with Escape.
import { type ReactNode, useId, useLayoutEffect, useRef } from 'react'

interface DialogProps {
    title: ReactNode
    onClose: () => void
    children: ReactNode
    /** The buttons under it. */
    actions: ReactNode
}

export function Dialog({ title, onClose, children, actions }: DialogProps) {
    const dialog = useRef<HTMLDialogElement>(null)
    const heading = useId()

    // A layout effect: its cleanup runs while the dialog is still in the page, which is when closing it
    // gives the focus back to what opened it.
    useLayoutEffect(() => {
        const node = dialog.current as HTMLDialogElement
        node.showModal()
        return () => node.close()
    }, [])

    return (
        <dialog
            ref={dialog}
            className="dialog"
            aria-labelledby={heading}
            // However the browser closed it; one opened again since is not closed.
            onClose={() => dialog.current?.open || onClose()}
        >
            <header className="dialog__head">
                <h2 className="h" id={heading}>
                    {title}
                </h2>
            </header>
            <div className="dialog__body">{children}</div>
            <footer className="dialog__foot">{actions}</footer>
        </dialog>
    )
}
