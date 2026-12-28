// SPDX-License-Identifier: Apache-2.0
// The parts of a sentence about a rule, with the names of actions and a condition as written told apart.

import { ErrorIcon } from '@grantgate/ui'
import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import type { Part } from '../rule-words.ts'

export const Said = ({ parts }: { parts: readonly Part[] }) =>
    parts.map((part, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one sentence, in their order
        <Fragment key={at}>
            {typeof part === 'string' ? part : 'name' in part ? <b>{part.name}</b> : <code>{part.code}</code>}
        </Fragment>
    ))

/** Said where the draft holds something else than a list of rules, as the JSON page may leave it. */
export const UnreadableRules = () => {
    const { t } = useTranslation('build')

    return (
        <p role="alert" className="fault">
            <ErrorIcon />
            <span>{t('rules.unreadable')}</span>
        </p>
    )
}
