// SPDX-License-Identifier: Apache-2.0
import { type ComponentProps, useState } from 'react'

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
    onFocus,
    onBlur,
    'aria-disabled': inactive,
    'aria-busy': working,
    ...rest
}: ButtonProps) {
    const [focused, setFocused] = useState(false)
    // Turned off while the keyboard is on it, as while its own request runs, `disabled` would drop the focus
    // to the page. It says that it is off and does nothing, and stays reachable until the focus leaves.
    const held = disabled === true && focused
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
            disabled={disabled && !held}
            aria-disabled={busy || held || inactive || undefined}
            aria-busy={busy || working || undefined}
            // A submit button, or the Enter key in its form, sends nothing while busy.
            onClick={busy || held ? (event) => event.preventDefault() : onClick}
            onFocus={(event) => {
                setFocused(true)
                onFocus?.(event)
            }}
            onBlur={(event) => {
                // Still the page's focus when it is the window that lost it, as to another tab.
                if (event.currentTarget !== document.activeElement) setFocused(false)
                onBlur?.(event)
            }}
        />
    )
}
