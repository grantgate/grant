// SPDX-License-Identifier: Apache-2.0
// When and how one environment opens (04 §7.2), in a sheet beside the list. Every change goes into the draft.

import { Button } from '@grantgate/ui'
import { useTranslation } from 'react-i18next'
import type { Guardrails } from '../api.ts'
import { Dialog } from '../dialog.tsx'
import { member } from '../draft-document.ts'
import type { Item } from '../environment-facts.ts'
import type { Builder } from './configure.tsx'
import { EnvironmentApprovals, EnvironmentPasskey } from './environment-approvals.tsx'
import { EnvironmentFreezes } from './environment-freezes.tsx'
import { EnvironmentHours } from './environment-hours.tsx'
import { policyIssues, readablePolicy } from './environment-policy.ts'
import { Problems } from './problems.tsx'

export function EnvironmentPolicies({
    builder,
    environment,
    name,
    rails,
    onClose
}: {
    builder: Builder
    environment: Item
    name: string
    rails: Guardrails | undefined
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    const readable = readablePolicy(member(environment, 'policies'))
    const found = policyIssues(builder, environment)

    return (
        <Dialog
            className="sheet"
            title={t('environments.policies.title', { name })}
            onClose={onClose}
            actions={
                <Button variant="main" onClick={onClose}>
                    {t('environments.policies.done')}
                </Button>
            }
        >
            {readable ? (
                <fieldset className="sheet__fields" disabled={!builder.canEdit}>
                    <EnvironmentApprovals builder={builder} environment={environment} rails={rails} />
                    <EnvironmentPasskey builder={builder} environment={environment} />
                    <EnvironmentFreezes builder={builder} environment={environment} />
                    <EnvironmentHours builder={builder} environment={environment} />
                </fieldset>
            ) : (
                <>
                    <p className="soft">{t('environments.policies.unreadable')}</p>
                    <Problems found={found} />
                </>
            )}
        </Dialog>
    )
}
