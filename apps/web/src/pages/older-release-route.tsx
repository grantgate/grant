// SPDX-License-Identifier: Apache-2.0
// The settings of the older release route (`POST /internal/release`), for the owners of the one organization
// it serves. The server decides who may see them. The secret only goes in: the page holds it until it is
// saved.

import { Button } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, useEffect, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { type Api, apiFor, type LegacyReleaseSettings } from '../api.ts'
import { useFocusBack } from '../focus-back.ts'
import { OrgGate, type PinnedOrganization } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { Repositories } from './older-release-repositories.tsx'
import { legacyReleaseKey, notTheirs, Refused, Saved, useSave } from './older-release-save.tsx'
import { timeText } from './shown.ts'

export function OlderReleaseRoute() {
    const { t } = useTranslation('settings')

    return (
        <OrgGate title={t('olderRelease.title')} wide>
            {(me, organization) => <Settings viewer={me.user.id} organization={organization} />}
        </OrgGate>
    )
}

function Settings({ viewer, organization }: { viewer: string; organization: PinnedOrganization }) {
    const { t } = useTranslation('settings')
    // Naming who it is for: another person signing in meanwhile is refused, though every tab is theirs then.
    const client = apiFor(organization.id, viewer)
    const settings = useQuery({
        queryKey: legacyReleaseKey(organization.id, viewer),
        queryFn: () => client.legacyRelease(),
        enabled: !organization.stopped
    })
    const projects = useQuery({
        queryKey: ['projects', organization.id],
        queryFn: () => client.projects(),
        enabled: !organization.stopped && settings.data !== undefined
    })

    if (!settings.data || notTheirs(settings.error)) {
        return settings.error ? <ErrorNote error={settings.error} /> : <p>{t('olderRelease.loading')}</p>
    }

    return (
        // Someone else signed in: what is here was read and written by the person before, and is kept for them.
        <div className="sections" hidden={organization.someoneElse}>
            <p className="lede">
                <Trans i18nKey="olderRelease.intro" ns="settings" components={{ code: <code /> }} />
            </p>
            <ErrorNote error={settings.error} />
            <SecretForm
                viewer={viewer}
                organization={organization}
                client={client}
                secret={settings.data.secret}
            />
            <ErrorNote error={projects.error} />
            {projects.data && (
                <Repositories
                    organization={organization}
                    client={client}
                    viewer={viewer}
                    projects={projects.data}
                    settings={settings.data}
                />
            )}
        </div>
    )
}

function SecretForm({
    viewer,
    organization,
    client,
    secret
}: {
    viewer: string
    organization: PinnedOrganization
    client: Api
    secret: LegacyReleaseSettings['secret']
}) {
    const { t } = useTranslation('settings')
    const [value, setValue] = useState('')
    const { busy, saved, error, save, begin, confirming, edited } = useSave(organization)
    const { someoneElse, stopped } = organization
    const form = useFocusBack(busy || confirming || stopped)

    // What one person typed is not left for the next to send.
    useEffect(() => {
        if (someoneElse) setValue('')
    }, [someoneElse])

    const submit = (event: FormEvent) => {
        event.preventDefault()
        save(async () => {
            await client.setLegacyReleaseSecret(value)
            setValue('')
        })
    }

    return (
        <form ref={form} onSubmit={submit} className="sections later narrow">
            {/* Nothing is typed while it saves: it would be lost, or be called saved. */}
            <fieldset disabled={busy || confirming || stopped} className="sections">
                <legend className="h">{t('olderRelease.sharedSecret')}</legend>
                <p>
                    {secret
                        ? t('olderRelease.setVersion', {
                              version: secret.version,
                              when: timeText(secret.updatedAt)
                          })
                        : t('olderRelease.notSet')}
                </p>
                <label className="control">
                    <span className="label">{t('olderRelease.newSecret')}</span>
                    <input
                        type="password"
                        autoComplete="new-password"
                        className="input"
                        value={value}
                        required
                        onChange={(event) => {
                            setValue(event.target.value)
                            edited()
                        }}
                    />
                </label>
                <p className="help">{t('olderRelease.secretHelp')}</p>
                <Button type="submit" variant="main">
                    {t('olderRelease.saveSecret')}
                </Button>
            </fieldset>
            <Refused error={error} confirm={stopped ? undefined : { userId: viewer, begin }} />
            <Saved saved={saved} />
        </form>
    )
}
