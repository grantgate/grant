// SPDX-License-Identifier: Apache-2.0
// The `?` beside a heading or a box. It is no <button>: one inside a disabled fieldset cannot be pressed,
// and someone who may only look reads what a thing is for too.

import { HelpIcon } from '@grantgate/ui'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { closeHelp, openHelp, useHelp } from './help-state.ts'
import type { HelpTopic } from './help-topics.ts'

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
