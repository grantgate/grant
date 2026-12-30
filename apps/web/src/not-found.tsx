// SPDX-License-Identifier: Apache-2.0
// What an address that no page answers to shows, and what a link to another organization shows to someone
// who is no member of it: the two must not be told apart.

import { Link } from '@tanstack/react-router'
import { Trans, useTranslation } from 'react-i18next'
import { Page } from './ui.tsx'

export function NotFound() {
    const { t } = useTranslation()

    return (
        <Page title={t('notFound.title')}>
            <p>
                <Trans
                    i18nKey="notFound.help"
                    values={{
                        link: (
                            <Link to="/" className="underline">
                                {t('homePage')}
                            </Link>
                        )
                    }}
                />
            </p>
        </Page>
    )
}
