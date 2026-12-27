// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react'
import { ErrorIcon, InfoIcon, WarnIcon } from './icons/icons.tsx'

const TONES = {
    error: { className: 'note note--fail', Icon: ErrorIcon, role: 'alert' },
    care: { className: 'note note--care', Icon: WarnIcon, role: 'note' },
    plain: { className: 'note', Icon: InfoIcon, role: 'note' }
}

export interface NoteProps {
    tone?: keyof typeof TONES
    /** What is wrong. */
    title: ReactNode
    /** How to mend it. */
    children?: ReactNode
    /** What to press or open to mend it. */
    actions?: ReactNode
}

/** A notice. An error is read out to screen readers as it appears. */
export function Note({ tone = 'plain', title, children, actions }: NoteProps) {
    const { className, Icon, role } = TONES[tone]

    return (
        <div className={className} role={role}>
            <Icon />
            <div className="note__body">
                <p className="note__title">{title}</p>
                {/* One element, so that text and the elements in it stay a sentence. */}
                {children && <div className="note__more">{children}</div>}
                {actions && <div className="note__actions">{actions}</div>}
            </div>
        </div>
    )
}
