// SPDX-License-Identifier: Apache-2.0
// The value a project keeps of one secret for one connection, and setting or deleting it. A value is typed
// into its field and sent: it is kept nowhere else, and nothing ever reads it back. For a chat connection the
// value is a webhook URL, which is where channels post, and it is spoken of as that.

import { VAR_NAME } from '@grantgate/config-model'
import { Button, Field } from '@grantgate/ui'
import { useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    ApiError,
    type ProjectSecretConnection,
    type ProjectSecretsView,
    type ProjectSecretValue
} from '../api.ts'
import { Dialog } from '../dialog.tsx'
import { currentLocale } from '../i18n.ts'
import { list } from '../server-words.ts'
import { ErrorNote, useShown } from '../ui.tsx'
import { useBuilder } from './configure.tsx'
import { timeText } from './shown.ts'

/** Which sentence says who set a value: a name is the account's own choice, and is said to be. */
const setBy = ({ updatedByName: name, updatedByEmail: email }: ProjectSecretValue) =>
    name && email
        ? 'secretValueBoth'
        : name
          ? 'secretValueChosen'
          : email
            ? 'secretValue'
            : 'secretValueUnnamed'

/** Where the list of a project's values is cached. */
export const secretsKey = (organization: string, project: string) => [
    'project-secrets',
    organization,
    project
]

/** The words for a webhook URL where they differ from those for a value that requests send. */
const WORDS = {
    value: {
        none: 'secretNoValue',
        own: 'secretRunProject',
        shared: 'secretRunConnection',
        unkept: 'secretRunNone',
        shut: 'secretNotAllowed',
        who: 'secretProtected',
        set: 'secretSet',
        replace: 'secretReplace',
        delete: 'secretDelete',
        setName: 'secretSetName',
        replaceName: 'secretReplaceName',
        deleteName: 'secretDeleteName',
        field: 'secretField',
        goneShared: 'secretDeleteShared',
        goneNone: 'secretDeleteNone'
    },
    address: {
        none: 'hookNoValue',
        own: 'hookRunProject',
        shared: 'hookRunConnection',
        unkept: 'hookRunNone',
        shut: 'hookNotAllowed',
        who: 'hookWho',
        set: 'hookSet',
        replace: 'hookReplace',
        delete: 'hookDelete',
        setName: 'hookSetName',
        replaceName: 'hookReplaceName',
        deleteName: 'hookDeleteName',
        field: 'hookField',
        goneShared: 'hookDeleteShared',
        goneNone: 'hookDeleteNone'
    }
} as const

/** Whom a webhook URL is for, by the channels of the draft that post to it. */
function PostedBy({ channels }: { channels: readonly string[] }) {
    const { t } = useTranslation('build')

    return channels.length === 0
        ? t('variables.hookUnposted')
        : t('variables.hookPostedBy', {
              count: channels.length,
              channels: list([...channels], currentLocale())
          })
}

interface Asked {
    what: 'set' | 'delete'
    /** As they were when the dialog showed them: what is sent says it saw these. */
    connection: ProjectSecretConnection
    value: ProjectSecretValue | undefined
}

export function ValueAt({
    name,
    connection,
    channels,
    off,
    view,
    refresh,
    read,
    back
}: {
    name: string
    connection: ProjectSecretConnection
    /** The channels of the draft that post to what is kept here, for a webhook URL. */
    channels: readonly string[]
    /** The connection is turned off. */
    off: boolean
    view: ProjectSecretsView
    /** Reads the values again, as after any change. */
    refresh: () => Promise<ProjectSecretsView | undefined>
    /** The draft reads the name through this connection, so this stays on the page without a value. */
    read: boolean
    /** Puts the keyboard somewhere once the page is drawn again. */
    back: (target: () => HTMLElement | null) => void
}) {
    const { t } = useTranslation('build')
    const { archived, stopped } = useBuilder()
    const [asked, setAsked] = useState<Asked>()
    const set = useRef<HTMLButtonElement>(null)
    const value = view.items.find((each) => each.connectionId === connection.id && each.name === name)
    const shared = connection.secrets.includes(name)
    const words = WORDS[connection.keeps]
    const hook = connection.keeps === 'address'
    // A link may come for an address that nothing saved reads, which no place lists: the connection says of
    // those. Without either, nothing is offered.
    const change =
        view.places.find((each) => each.connectionId === connection.id && each.name === name)?.change ??
        (hook ? connection.change : 'allowed')
    const kept = value ? words.own : shared ? words.shared : words.unkept
    // Where the project may not use the connection nothing is sent, and only deleting is left. Cards through
    // one that is turned off go nowhere either.
    const run = !connection.allowed
        ? hook && !value
            ? 'hookShut'
            : words.shut
        : hook && off
          ? 'hookOff'
          : kept
    const fault = !connection.allowed || (hook && off) || kept === words.unkept
    const offered = !archived && change !== undefined && change !== 'protected'
    // As the server takes names: a configuration may spell one that no value can be kept under.
    const taken = VAR_NAME.test(name)
    const named = { name, connection: connection.name }

    return (
        <div className="space-y-1" data-at={connection.id}>
            <h4>{t('variables.secretAt', named)}</h4>
            {hook ? (
                <p className="soft">
                    <PostedBy channels={channels} />
                </p>
            ) : (
                connection.address && (
                    <p className="soft">{t('variables.secretSentTo', { address: connection.address })}</p>
                )
            )}
            <p>
                {value
                    ? t(`variables.${setBy(value)}`, {
                          version: value.version,
                          fingerprint: value.fingerprint,
                          email: value.updatedByEmail,
                          name: value.updatedByName,
                          when: timeText(value.updatedAt)
                      })
                    : t(`variables.${words.none}`)}
            </p>
            <p className={fault ? 'fault fault--care' : 'soft'}>
                {t(`variables.${run}`, { connection: connection.name })}
            </p>
            {!archived && change === 'protected' && <p className="soft">{t(`variables.${words.who}`)}</p>}
            {offered && change === 'step_up' && <p className="soft">{t('variables.secretStepUp')}</p>}
            {!taken && <p className="soft">{t('variables.secretNameRefused')}</p>}
            {offered && taken && (
                <p className="flex flex-wrap gap-2">
                    {connection.allowed && (
                        <button
                            type="button"
                            ref={set}
                            className="underline"
                            disabled={stopped}
                            aria-label={t(`variables.${value ? words.replaceName : words.setName}`, named)}
                            onClick={() => setAsked({ what: 'set', connection, value })}
                        >
                            {t(`variables.${value ? words.replace : words.set}`)}
                        </button>
                    )}
                    {value && (
                        <button
                            type="button"
                            className="underline"
                            disabled={stopped}
                            aria-label={t(`variables.${words.deleteName}`, named)}
                            onClick={() => setAsked({ what: 'delete', connection, value })}
                        >
                            {t(`variables.${words.delete}`)}
                        </button>
                    )}
                </p>
            )}
            {asked && (
                <SecretDialog
                    name={name}
                    channels={channels}
                    opened={asked}
                    refresh={refresh}
                    onClose={() => setAsked(undefined)}
                    // What opened it may be gone with the value, so the keyboard is given a place.
                    onDone={(now) => {
                        setAsked(undefined)
                        const stays =
                            read ||
                            now?.items.some(
                                (each) => each.connectionId === connection.id && each.name === name
                            )
                        back(() => (stays ? set.current : document.getElementById('project-secrets')))
                    }}
                />
            )}
        </div>
    )
}

function SecretDialog({
    name,
    channels,
    opened,
    refresh,
    onClose,
    onDone
}: {
    name: string
    channels: readonly string[]
    opened: Asked
    refresh: () => Promise<ProjectSecretsView | undefined>
    onClose: () => void
    onDone: (now: ProjectSecretsView | undefined) => void
}) {
    const { t } = useTranslation('build')
    const { project, organization, client, viewer, stopped } = useBuilder()
    const cache = useQueryClient()
    const [saw, setSaw] = useState(opened)
    const [typed, setTyped] = useState('')
    const [busy, setBusy] = useState(false)
    const [confirming, setConfirming] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const shown = useShown()
    const form = useId()
    const { what, connection, value } = saw
    const held = busy || confirming
    const ready = !held && !stopped && (what === 'set' ? typed !== '' : value !== undefined)

    // What the server answered goes into the list before it is read again, so that a change that was saved
    // does not look lost where the reading fails.
    const saved = async (next?: ProjectSecretValue) => {
        const key = secretsKey(organization, project)

        await cache.cancelQueries({ queryKey: key })
        cache.setQueryData<ProjectSecretsView>(key, (old) => {
            if (!old) return old
            const others = old.items.filter(
                (each) => each.connectionId !== connection.id || each.name !== name
            )

            return { ...old, items: next ? [...others, next] : others }
        })

        return cache.getQueryData<ProjectSecretsView>(key)
    }

    // Called directly, not through a mutation: what a mutation is called with stays in its cache.
    const send = async () => {
        setBusy(true)
        setError(null)

        try {
            let now: ProjectSecretsView | undefined

            if (what === 'set') {
                const next = await client.setProjectSecret(project, connection.id, name, {
                    value: typed,
                    connectionRowVersion: connection.rowVersion,
                    replaces: value
                        ? { id: value.id, version: value.version, fingerprint: value.fingerprint }
                        : null
                })
                now = await saved(next)
            } else if (value) {
                await client.deleteProjectSecret(project, connection.id, name, value)
                now = await saved()
            }
            void refresh()
            if (shown.current) onDone(now)
        } catch (caught) {
            // The connection or the value is another now: shown as it is, for the person to send again.
            const view = caught instanceof ApiError && caught.status === 409 ? await refresh() : undefined
            if (!shown.current) return
            if (view) {
                setSaw({
                    what,
                    connection: view.connections.find((each) => each.id === connection.id) ?? connection,
                    value: view.items.find(
                        (each) => each.connectionId === connection.id && each.name === name
                    )
                })
            }
            setError(caught)
            setBusy(false)
        }
    }

    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (ready) void send()
    }

    const title = what === 'delete' ? 'secretDeleteTitle' : value ? 'secretReplaceTitle' : 'secretSetTitle'
    const words = WORDS[connection.keeps]
    const hook = connection.keeps === 'address'
    const gone = connection.secrets.includes(name) ? words.goneShared : words.goneNone

    return (
        <Dialog
            title={t(`variables.${title}`, { name })}
            stays={held}
            onClose={onClose}
            actions={
                <>
                    <Button disabled={held} onClick={onClose}>
                        {t('variables.cancel')}
                    </Button>
                    <Button
                        type="submit"
                        form={form}
                        variant={what === 'set' ? 'main' : 'danger-main'}
                        disabled={!ready}
                    >
                        {t(`variables.${what === 'set' ? 'secretSave' : words.delete}`)}
                    </Button>
                </>
            }
        >
            <form id={form} className="space-y-3" onSubmit={submit}>
                {what === 'set' ? (
                    <>
                        {hook ? (
                            <>
                                <p>
                                    <PostedBy channels={channels} />
                                </p>
                                <p>{t('variables.hookSetBody')}</p>
                            </>
                        ) : (
                            <p>
                                {t(
                                    connection.address
                                        ? 'variables.secretSetBody'
                                        : 'variables.secretSetUnaddressed',
                                    {
                                        address: connection.address,
                                        connection: connection.name
                                    }
                                )}
                            </p>
                        )}
                        <Field
                            label={t(`variables.${words.field}`)}
                            type="password"
                            autoComplete="new-password"
                            value={typed}
                            disabled={held}
                            onChange={(event) => setTyped(event.target.value)}
                        />
                    </>
                ) : (
                    <>
                        <p>{t(`variables.${gone}`, { connection: connection.name })}</p>
                        {hook && <p>{t('variables.hookDeleteRevoke')}</p>}
                    </>
                )}
            </form>
            <ErrorNote
                error={error}
                confirm={{
                    userId: viewer,
                    disabled: held,
                    begin: () => {
                        setConfirming(true)

                        return (confirmed) => {
                            setConfirming(false)
                            if (confirmed) void send()
                        }
                    }
                }}
            />
        </Dialog>
    )
}
