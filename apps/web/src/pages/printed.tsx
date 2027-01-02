// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from 'react-i18next'
import { printable } from '../channel-edits.ts'

/** A stored document, printed to be read, without the targets that may be credentials. */
export function Printed({ document }: { document: unknown }) {
    const { t } = useTranslation('settings')
    const { shown, left } = printable(document, t('config.targetNotShown'))

    return (
        <>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it */}
            <pre className="code" tabIndex={0}>
                {JSON.stringify(shown, null, 2)}
            </pre>
            {left && <p className="help">{t('config.targetsLeftOut')}</p>}
        </>
    )
}
