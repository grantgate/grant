// SPDX-License-Identifier: Apache-2.0
// A question over the page: a modal dialog, so the browser holds the focus in it and closes it with Escape.
import { type ReactNode, type SyntheticEvent, useId, useLayoutEffect, useRef } from 'react'

interface DialogProps {
    /** The heading; a dialog with none says its name with a label instead. */
    title?: ReactNode
    label?: string
    onClose: () => void
    children: ReactNode
    /** The buttons, or the keys, under it. */
    actions?: ReactNode
    className?: string
    bodyClassName?: string
    footerClassName?: string
    /** A close the browser started, which a composing input may be holding its keys back from. */
    onCancel?: (event: SyntheticEvent<HTMLDialogElement, Event>) => void
}

export function Dialog({
    title,
    label,
    onClose,
    children,
    actions,
    className,
    bodyClassName,
    footerClassName,
    onCancel
}: DialogProps) {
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
            className={className ? `dialog ${className}` : 'dialog'}
            aria-labelledby={title ? heading : undefined}
            aria-label={title ? undefined : label}
            // However the browser closed it; one opened again since is not closed.
            onClose={() => dialog.current?.open || onClose()}
            onCancel={onCancel}
        >
            {title && (
                <header className="dialog__head">
                    <h2 className="h" id={heading}>
                        {title}
                    </h2>
                </header>
            )}
            <div className={bodyClassName ? `dialog__body ${bodyClassName}` : 'dialog__body'}>{children}</div>
            {actions && (
                <footer className={footerClassName ? `dialog__foot ${footerClassName}` : 'dialog__foot'}>
                    {actions}
                </footer>
            )}
        </dialog>
    )
}
