// SPDX-License-Identifier: Apache-2.0
// A line of steps, with what its marks mean said in the language of the page.

import { Trail as Line } from '@grantgate/ui'
import type { ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'

export function Trail(props: Omit<ComponentProps<typeof Line>, 'said'>) {
    const { t } = useTranslation()
    const said = {
        done: t('trail.done'),
        now: t('trail.now'),
        next: t('trail.next'),
        hold: t('trail.hold'),
        bad: t('trail.bad')
    }

    return <Line {...props} said={said} />
}
