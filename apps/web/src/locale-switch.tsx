// SPDX-License-Identifier: Apache-2.0
// The language switch, in the person menu and on the way in.

import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { chooseLocale, LOCALES, type Locale, useRequestedLocale } from './i18n.ts'

const NAMES: Record<Locale, 'language.english' | 'language.thai'> = {
    en: 'language.english',
    th: 'language.thai'
}

export function LocaleSwitch({ className, compact }: { className?: string; compact?: boolean }) {
    const { t } = useTranslation()
    const locale = useRequestedLocale()
    const id = useId()
    const [failed, setFailed] = useState(false)

    const pick = (value: Locale) => {
        setFailed(false)
        void chooseLocale(value).catch(() => setFailed(true))
    }

    return (
        <fieldset className={`locale${compact ? ' locale--foot' : ''}${className ? ` ${className}` : ''}`}>
            <legend className={compact ? 'sr' : 'label'}>{t('language.label')}</legend>
            <div className="seg">
                {LOCALES.map((value) => (
                    <label key={value}>
                        <input
                            type="radio"
                            name={id}
                            value={value}
                            checked={locale === value}
                            onChange={() => pick(value)}
                        />
                        {t(NAMES[value])}
                    </label>
                ))}
            </div>
            {failed && (
                <p role="alert" className="locale__error">
                    {t('language.loadFailed')}
                </p>
            )}
        </fieldset>
    )
}
