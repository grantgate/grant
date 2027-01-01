// SPDX-License-Identifier: Apache-2.0
// The secrets a project's configuration names (04 §14.2): what reads each, where a value for it is kept, and
// for those who may write secrets, the project's own values.

import { Note } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearch } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, type ProjectSecretsView } from '../api.ts'
import { HelpButton } from '../help-button.tsx'
import { heldBy, type NamedSecret, readAskedSecret, type SecretReader, secretUses } from '../secret-facts.ts'
import { ErrorNote } from '../ui.tsx'
import { useBuilder } from './configure.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { secretsKey, ValueAt } from './secret-values.tsx'
import { Places, Where } from './variable-places.tsx'

const STATES = {
    kept: 'secretKept',
    missing: 'secretMissing',
    none: 'secretNoConnection',
    gone: 'secretGone',
    unknown: 'secretUnknown'
} as const

export function ProjectSecrets() {
    const { t } = useTranslation('build')
    const { project, document: draft, client, organization, canConfigure, archived, stopped } = useBuilder()
    const { secrets: named, unread } = useMemo(() => secretUses(draft), [draft])
    // Never a value: what is listed of one is its version, its fingerprint and who set it when.
    const values = useQuery({
        queryKey: secretsKey(organization, project),
        queryFn: () => client.projectSecrets(project),
        enabled: canConfigure && !stopped
    })
    const view = values.data
    const focusNext = useFocusNext()
    const [, setDrawn] = useState(0)
    // Held here, as a row may go with the value deleted from it.
    const back = (target: () => HTMLElement | null) => {
        focusNext(target)
        setDrawn((times) => times + 1)
    }
    const refresh = async () => (await values.refetch()).data
    // The one a link came for, which a channel not saved yet may be the only one to name.
    const asked = readAskedSecret(useSearch({ strict: false }))
    // A value kept under a name the draft does not name is listed too, so that it can be seen and deleted.
    const secrets: NamedSecret[] = [
        ...named,
        ...[...new Set([...(view?.items.map((value) => value.name) ?? []), asked.secret])]
            .filter((name) => name !== undefined)
            .filter((name) => !named.some((secret) => secret.name === name))
            .map((name) => ({ name, listed: false, description: '', readers: [] }))
    ]
    // Who may not write secrets is told nothing of the values, which is not a fault to show.
    const refused = values.error instanceof ApiError && values.error.code === 'auth.forbidden'
    const connections = useQuery({
        queryKey: ['connections', organization],
        queryFn: () => client.connections()
    })

    return (
        <section className="space-y-4" aria-labelledby="project-secrets" data-help="secret.name">
            <div className="helphead">
                <h2 className="h h--l" id="project-secrets" tabIndex={-1}>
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
            <ErrorNote error={refused ? null : values.error}>
                <button type="button" className="underline" onClick={() => void values.refetch()}>
                    {t('variables.tryAgain')}
                </button>
            </ErrorNote>
            {archived && view && <p className="soft">{t('variables.secretArchived')}</p>}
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
                                view={view}
                                {...(asked.secret === secret.name && {
                                    asked: { connection: asked.connection }
                                })}
                                refresh={refresh}
                                back={back}
                            />
                        </li>
                    ))}
                </ul>
            )}
        </section>
    )
}

/** What the draft calls the channels that post to what is kept of a name for a connection. */
const postingTo = ({ readers }: NamedSecret, connection: string) =>
    readers
        .filter(({ owner, connection: id }) => owner.kind === 'channel' && id.toLowerCase() === connection)
        .map(({ owner }) => owner.name || owner.id)

function Row({
    project,
    secret,
    unsure,
    connections,
    view,
    asked,
    refresh,
    back
}: {
    project: string
    secret: NamedSecret
    /** Something may read it without being seen to. */
    unsure: boolean
    connections: Parameters<typeof heldBy>[1]
    view: ProjectSecretsView | undefined
    /** A link came for this one. */
    asked?: { connection: string | undefined }
    refresh: () => Promise<ProjectSecretsView | undefined>
    back: (target: () => HTMLElement | null) => void
}) {
    const { t } = useTranslation('build')
    const heading = useRef<HTMLHeadingElement>(null)
    // Once what is kept is read, so that what the link came for is on the page.
    const arrived = asked !== undefined && view !== undefined

    useEffect(() => {
        if (arrived) heading.current?.focus()
    }, [arrived])
    // Where a value can be kept: the connections it is read through, and those one is kept for.
    const through = new Set([
        ...secret.readers.map((reader) => reader.connection.toLowerCase()),
        ...(view?.items.filter((value) => value.name === secret.name).map((value) => value.connectionId) ??
            []),
        ...(asked?.connection ? [asked.connection.toLowerCase()] : [])
    ])
    const offered = view?.connections.filter((connection) => through.has(connection.id)) ?? []

    return (
        <>
            <div className="varrow__name">
                <h3 ref={heading} tabIndex={-1}>
                    <code>{secret.name}</code>
                </h3>
            </div>
            <div className="varrow__value">
                {secret.description && <p>{secret.description}</p>}
                <p className="soft">{t(secret.listed ? 'variables.listed' : 'variables.notListed')}</p>
                {view &&
                    offered.map((connection) => (
                        <ValueAt
                            key={connection.id}
                            name={secret.name}
                            connection={connection}
                            channels={postingTo(secret, connection.id)}
                            off={
                                connections?.find((each) => each.id === connection.id)?.status === 'disabled'
                            }
                            view={view}
                            refresh={refresh}
                            // A link's row stays, with its button, whatever is deleted from it.
                            read={
                                asked?.connection?.toLowerCase() === connection.id ||
                                secret.readers.some(
                                    (reader) => reader.connection.toLowerCase() === connection.id
                                )
                            }
                            back={back}
                        />
                    ))}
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
                                <Held reader={reader} connections={connections} view={view} />
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </>
    )
}

/** Where a reader finds it: the project's value, where it keeps one, comes before its connection's. */
function Held({
    reader,
    connections,
    view
}: {
    reader: SecretReader
    connections: Parameters<typeof heldBy>[1]
    view: ProjectSecretsView | undefined
}) {
    const { t } = useTranslation('build')
    const { state, connection } = { connection: undefined, ...heldBy(reader, connections) }
    const request = reader.owner.kind === 'action'
    const own = view?.items.some(
        (value) => value.name === reader.asked && value.connectionId === connection?.id
    )
    // Without the list of values, the project may keep one that the connection does not.
    const missing = !view ? 'secretOwnMissing' : request ? 'secretMissingBoth' : 'hookMissingBoth'
    const said = own ? 'secretByProject' : state === 'missing' ? missing : STATES[state]
    const words = t(`variables.${said}`, { connection: connection?.name })
    const fine = own || state === 'kept' || state === 'unknown' || said === 'secretOwnMissing'

    return (
        // Apart from the link above it, so that each of the two can be pressed.
        <p className={fine ? 'soft mt-2' : 'fault fault--care mt-2'}>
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
