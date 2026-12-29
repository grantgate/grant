// SPDX-License-Identifier: Apache-2.0
// Who holds which roles in a project (12 §12.3): project admins and the organization's owners and admins give
// roles, for good or until a date at most 30 days away, change them and take them back.

import { Button, Note } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { useParams } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { ApiError, apiFor, type Me } from '../api.ts'
import { rolesNode } from '../audit-words.tsx'
import { currentLocale } from '../i18n.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { useProjectPermissions } from '../project-access.ts'
import { ErrorNote } from '../ui.tsx'

/** A moment with its day and time in the reader's zone: a role that ends at 09:00 is gone that morning. */
const whenText = (iso: string) =>
    new Intl.DateTimeFormat(currentLocale() === 'th' ? 'th-TH-u-ca-gregory' : 'en-GB', {
        dateStyle: 'medium',
        timeStyle: 'short'
    }).format(new Date(iso))

const listKey = (organization: PinnedOrganization, project: string) =>
    ['project-access-list', organization.id, organization.viewer, project] as const

export function ProjectAccess() {
    const { t } = useTranslation('operate')

    return (
        <OrgGate title={t('access.title')} ownHeading wide>
            {(me, organization) => <AccessPage me={me} organization={organization} />}
        </OrgGate>
    )
}

function AccessPage({ organization }: { me: Me; organization: PinnedOrganization }) {
    const { t } = useTranslation('operate')
    const { project } = useParams({ strict: false }) as { project: string }
    const access = useProjectPermissions(project, organization)
    const allowed = access.permissions?.includes('project.access.manage') === true

    return (
        <>
            <h1 className="title">{t('access.title')}</h1>
            {access.state === 'loading' ? (
                access.waiting ? (
                    <p className="soft" role="status">
                        {t('access.offline')}
                    </p>
                ) : (
                    <p>{t('access.loadingAccess')}</p>
                )
            ) : access.state === 'failed' ? (
                <ErrorNote error={access.error}>
                    {access.again && (
                        <Button
                            busy={access.again.asking}
                            disabled={access.again.stopped}
                            onClick={access.again.ask}
                        >
                            {access.again.asking ? t('access.checking') : t('access.retry')}
                        </Button>
                    )}
                </ErrorNote>
            ) : access.state === 'refused' &&
              !(access.error instanceof ApiError && access.error.code === 'auth.forbidden') ? (
                <ErrorNote error={access.error} />
            ) : !allowed ? (
                <Note tone="error" title={t('access.denied')}>
                    <p>{t('access.deniedHelp')}</p>
                </Note>
            ) : (
                <AccessList project={project} organization={organization} />
            )}
        </>
    )
}

function AccessList({ project, organization }: { project: string; organization: PinnedOrganization }) {
    const { t } = useTranslation('operate')
    const { t: auditT } = useTranslation('audit')
    const key = listKey(organization, project)
    const { stopped, viewer } = organization
    const client = apiFor(organization.id, organization.viewer)

    const rows = useQuery({
        queryKey: key,
        queryFn: () => client.projectAccess(project),
        enabled: !stopped
    })
    useAskAgainOnError(rows.error)

    return (
        <>
            <p className="lede">{t('access.lede')}</p>
            <p className="soft">{t('access.implicit')}</p>
            <p className="soft">{t('access.changesApply')}</p>
            {rows.isPending && rows.isPaused && (
                <p className="soft" role="status">
                    {t('access.offline')}
                </p>
            )}
            {rows.isPending && !rows.isPaused && <p>{t('access.loading')}</p>}
            <ErrorNote error={rows.error}>
                <Button busy={rows.isFetching} disabled={stopped} onClick={() => void rows.refetch()}>
                    {rows.isFetching ? t('access.checking') : t('access.retry')}
                </Button>
            </ErrorNote>
            {rows.data && rows.data.length === 0 && <p className="soft">{t('access.empty')}</p>}
            {rows.data && rows.data.length > 0 && (
                <table className="ledger">
                    <thead>
                        <tr>
                            <th scope="col">{t('access.person')}</th>
                            <th scope="col">{t('access.roles')}</th>
                            <th scope="col">{t('access.until')}</th>
                            <th scope="col">{t('access.givenBy')}</th>
                            <th scope="col">{t('access.since')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.data.map((row) => (
                            <tr key={row.userId}>
                                <th scope="row">
                                    <span className="ledger__free">
                                        {row.name || row.email ? (
                                            row.name || row.email
                                        ) : (
                                            <>
                                                <span className="soft">{t('access.gonePerson')}</span>{' '}
                                                <code>{row.userId}</code>
                                            </>
                                        )}
                                        {row.userId === viewer && (
                                            <span className="soft"> ({t('access.self')})</span>
                                        )}
                                    </span>
                                    {row.name && row.email && (
                                        <span className="ledger__under">{row.email}</span>
                                    )}
                                </th>
                                <td data-label={t('access.roles')}>{rolesNode(row.roles, auditT)}</td>
                                <td data-label={t('access.until')}>
                                    {row.expiresAt ? whenText(row.expiresAt) : t('access.noEnd')}
                                </td>
                                <td data-label={t('access.givenBy')}>
                                    {row.grantedByName ? (
                                        row.grantedByName
                                    ) : row.grantedBy ? (
                                        <>
                                            <span className="soft">{t('access.gonePerson')}</span>{' '}
                                            <code>{row.grantedBy}</code>
                                        </>
                                    ) : (
                                        t('access.unknownGrantor')
                                    )}
                                </td>
                                <td data-label={t('access.since')}>{whenText(row.grantedAt)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </>
    )
}
