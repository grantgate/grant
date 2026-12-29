// SPDX-License-Identifier: Apache-2.0
// The secrets a project's configuration names (04 §14.2): what reads each, and whether the connection asked
// for it keeps one. A project keeps no value of its own, so nothing is set here.

import { Note } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useId, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { HelpButton } from '../help-button.tsx'
import { heldBy, type NamedSecret, type SecretReader, secretUses } from '../secret-facts.ts'
import { ErrorNote } from '../ui.tsx'
import { useBuilder } from './configure.tsx'
import { Places, Where } from './variable-places.tsx'

const STATES = {
    kept: 'variables.secretKept',
    missing: 'variables.secretMissing',
    none: 'variables.secretNoConnection',
    gone: 'variables.secretGone',
    unknown: 'variables.secretUnknown'
} as const

export function ProjectSecrets() {
    const { t } = useTranslation('build')
    const { project, document: draft, client, organization } = useBuilder()
    const { secrets, unread } = useMemo(() => secretUses(draft), [draft])
    const connections = useQuery({
        queryKey: ['connections', organization],
        queryFn: () => client.connections()
    })
    const heading = useId()

    return (
        <section className="space-y-4" aria-labelledby={heading} data-help="secret.name">
            <div className="helphead">
                <h2 className="h h--l" id={heading}>
                    {t('variables.secrets')}
                </h2>
                <HelpButton topic="secret.name" name={t('variables.secrets')} />
            </div>
            <p className="soft">{t('variables.secretsLede', { template: '{{ secrets.NAME }}' })}</p>
            <ErrorNote error={connections.error}>
                <button type="button" className="underline" onClick={() => void connections.refetch()}>
                    {t('variables.tryAgain')}
                </button>
            </ErrorNote>
            {unread.length > 0 && (
                <Note tone="care" title={t('variables.secretsUnread')}>
                    <Places project={project} places={unread} />
                </Note>
            )}
            {secrets.length === 0 ? (
                <p>{t(unread.length > 0 ? 'variables.noSecretSeen' : 'variables.noSecret')}</p>
            ) : (
                <ul className="varrows">
                    {secrets.map((secret) => (
                        <li key={secret.name} data-secret={secret.name} className="varrow">
                            <Row
                                project={project}
                                secret={secret}
                                unsure={unread.length > 0}
                                connections={connections.data}
                            />
                        </li>
                    ))}
                </ul>
            )}
        </section>
    )
}

function Row({
    project,
    secret,
    unsure,
    connections
}: {
    project: string
    secret: NamedSecret
    /** Something may read it without being seen to. */
    unsure: boolean
    connections: Parameters<typeof heldBy>[1]
}) {
    const { t } = useTranslation('build')

    return (
        <>
            <div className="varrow__name">
                <h3>
                    <code>{secret.name}</code>
                </h3>
            </div>
            <div className="varrow__value">
                {secret.description && <p>{secret.description}</p>}
                <p className="soft">{t(secret.listed ? 'variables.listed' : 'variables.notListed')}</p>
            </div>
            <div className="varrow__reads">
                {secret.readers.length === 0 ? (
                    <p className="soft">{t(unsure ? 'variables.noneSeen' : 'variables.none')}</p>
                ) : (
                    <ul className="varplaces">
                        {secret.readers.map((reader, at) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: two places may be called the same
                            <li key={at}>
                                <Where project={project} place={reader} />
                                <Held reader={reader} connections={connections} />
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </>
    )
}

/** What the connection asked for it has to say. */
function Held({ reader, connections }: { reader: SecretReader; connections: Parameters<typeof heldBy>[1] }) {
    const { t } = useTranslation('build')
    const { state, connection } = { connection: undefined, ...heldBy(reader, connections) }
    const words = t(STATES[state], { connection: connection?.name })

    return (
        <p className={state === 'kept' || state === 'unknown' ? 'soft' : 'fault fault--care'}>
            {connection ? (
                <Link
                    to="/connections/$connection"
                    params={{ connection: connection.id }}
                    className="underline"
                >
                    {words}
                </Link>
            ) : (
                words
            )}
        </p>
    )
}
