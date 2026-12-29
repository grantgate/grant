// SPDX-License-Identifier: Apache-2.0
// A question over the page: a modal dialog, so the browser holds the focus in it and closes it with Escape.
// While what was asked is on its way it stays, as its answer is said in it.
import { type ReactNode, type SyntheticEvent, useId, useLayoutEffect, useRef } from 'react'
import { closeHelpIn } from './help-state.ts'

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
    /**
     * It must not be closed now, as while what it sends is on its way: Escape does nothing, and a dialog the
     * browser closes all the same opens again. The page itself may still take it away.
     */
    stays?: boolean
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
    stays,
    onCancel
}: DialogProps) {
    const dialog = useRef<HTMLDialogElement>(null)
    // Where the keyboard was last in it, for one that has to be opened again.
    const focused = useRef<HTMLElement | null>(null)
    const heading = useId()

    // A layout effect: its cleanup runs while the dialog is still in the page, which is when closing it
    // gives the focus back to what opened it.
    useLayoutEffect(() => {
        const node = dialog.current as HTMLDialogElement
        const opener = document.activeElement as HTMLElement | null
        node.showModal()
        return () => {
            closeHelpIn(node)
            node.close()
            // One opened again while what opened it was disabled has nowhere to give the focus back to: the
            // keyboard is then left in it, or on the body.
            const at = document.activeElement
            if (at === document.body || node.contains(at)) opener?.focus()
        }
    }, [])

    // A page can refuse Escape on `cancel` once only: browsers close the dialog on the next press whatever it
    // answers. A key that is prevented never gets that far. It is heard on the document, as what had the
    // focus may have been disabled meanwhile, which leaves the keys to the body.
    useLayoutEffect(() => {
        if (!stays) return
        const hold = (event: KeyboardEvent) => {
            const at = event.target as Node
            if (event.key !== 'Escape') return
            if (at === document.body || dialog.current?.contains(at)) event.preventDefault()
        }
        document.addEventListener('keydown', hold, true)
        return () => document.removeEventListener('keydown', hold, true)
    }, [stays])

    const closed = () => {
        const node = dialog.current
        // One opened again since is not closed.
        if (!node || node.open) return
        if (!stays) return onClose()

        const was = focused.current
        node.showModal()
        was?.focus()
    }

    return (
        <dialog
            ref={dialog}
            className={className ? `dialog ${className}` : 'dialog'}
            aria-labelledby={title ? heading : undefined}
            aria-label={title ? undefined : label}
            // However the browser closed it.
            onClose={closed}
            onCancel={(event) => {
                if (stays) event.preventDefault()
                onCancel?.(event)
            }}
            onFocus={(event) => {
                focused.current = event.target
            }}
        >
            {title && (
                <header className="dialog__head">
                    <h2 className="h" id={heading}>
                        {title}
                    </h2>
                </header>
            )}
            <div className={bodyClassName ? `dialog__body ${bodyClassName}` : 'dialog__body'}>{children}</div>
            {/* Not a `footer`: in a dialog that the top bar holds, one is read as the page's information. */}
            {actions && (
                <div className={footerClassName ? `dialog__foot ${footerClassName}` : 'dialog__foot'}>
                    {actions}
                </div>
            )}
        </dialog>
    )
}
