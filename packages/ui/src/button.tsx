// SPDX-License-Identifier: Apache-2.0
import type { ComponentProps } from 'react'

export interface ButtonProps extends ComponentProps<'button'> {
    /** `main` is ink, one in each context. `danger-main` is the last button before something is lost. */
    variant?: 'main' | 'default' | 'quiet' | 'danger' | 'danger-main'
    size?: 's' | 'm' | 'l'
    wide?: boolean
    /** Under way: pressing does nothing and a line moves along it. It keeps the focus, unlike `disabled`. */
    busy?: boolean
}

export function Button({
    variant = 'default',
    size = 'm',
    wide,
    busy,
    disabled,
    type = 'button',
    className,
    onClick,
    'aria-disabled': inactive,
    'aria-busy': working,
    ...rest
}: ButtonProps) {
    const classes = [
        'btn',
        variant !== 'default' && `btn--${variant}`,
        size !== 'm' && `btn--${size}`,
        wide && 'btn--wide',
        className
    ]

    return (
        <button
            {...rest}
            type={type}
            className={classes.filter(Boolean).join(' ')}
            disabled={disabled}
            aria-disabled={busy || inactive || undefined}
            aria-busy={busy || working || undefined}
            // A submit button, or the Enter key in its form, sends nothing while busy.
            onClick={busy ? (event) => event.preventDefault() : onClick}
        />
    )
}
