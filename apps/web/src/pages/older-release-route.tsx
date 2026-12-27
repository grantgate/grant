// SPDX-License-Identifier: Apache-2.0
// The settings of the older release route (`POST /internal/release`), for the owners of the one organization
// it serves. The server decides who may see them. The secret only goes in: the page holds it until it is
// saved.

import { Button } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, useEffect, useState } from 'react'
import { type Api, apiFor, type LegacyReleaseSettings } from '../api.ts'
import { OrgGate, type PinnedOrganization } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { Repositories } from './older-release-repositories.tsx'
import { legacyReleaseKey, notTheirs, Refused, Saved, useSave } from './older-release-save.tsx'

export function OlderReleaseRoute() {
    return (
        <OrgGate title="Older release route" wide>
            {(me, organization) => <Settings viewer={me.user.id} organization={organization} />}
        </OrgGate>
    )
}

function Settings({ viewer, organization }: { viewer: string; organization: PinnedOrganization }) {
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
        return settings.error ? <ErrorNote error={settings.error} /> : <p>Loading…</p>
    }

    return (
        // Someone else signed in: what is here was read and written by the person before, and is kept for them.
        <div className="sections" hidden={organization.someoneElse}>
            <p className="lede">
                Pipelines that send the older release bot’s payload to <code>POST /internal/release</code> are
                taken with what is saved here. The route will be removed in version 0.5.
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
    const [value, setValue] = useState('')
    const { busy, saved, error, save, begin, confirming, edited } = useSave(organization)
    const { someoneElse, stopped } = organization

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
        <form onSubmit={submit} className="sections later narrow">
            {/* Nothing is typed while it saves: it would be lost, or be called saved. */}
            <fieldset disabled={busy || confirming || stopped} className="sections">
                <legend className="h">Shared secret</legend>
                <p>
                    {secret
                        ? `Set (version ${secret.version}, changed ${new Date(secret.updatedAt).toLocaleString()}). Grant cannot show it again.`
                        : 'Not set. Every request is refused until it is.'}
                </p>
                <label className="control">
                    <span className="label">New secret</span>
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
                <p className="help">
                    At least 32 characters. It may be the one your pipelines already send. Saving needs a
                    passkey confirmation.
                </p>
                <Button type="submit" variant="main">
                    Save secret
                </Button>
            </fieldset>
            <Refused error={error} confirm={stopped ? undefined : { userId: viewer, begin }} />
            <Saved saved={saved} />
        </form>
    )
}
