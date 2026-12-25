// SPDX-License-Identifier: Apache-2.0
// The settings of the older release route (`POST /internal/release`), for the owners of the one organization
// it serves. The server decides who may see them. The secret only goes in: the page holds it until it is
// saved.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useEffect, useState } from 'react'
import { type Api, ApiError, apiFor, type LegacyReleaseSettings } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { Button, ErrorNote } from '../ui.tsx'

/** By who asks too: what one person was answered is not shown to the next to sign in. */
export const legacyReleaseKey = (organization: string, viewer: string) => [
    'older-release-route',
    organization,
    viewer
]

/** The server does not give this person the settings, whatever it answered before. */
export const notTheirs = (error: unknown) =>
    error instanceof ApiError && (error.status === 403 || error.status === 404)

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

    if (!settings.data || notTheirs(settings.error)) {
        return settings.error ? <ErrorNote error={settings.error} /> : <p>Loading…</p>
    }

    return (
        // Someone else signed in: what is here was read and written by the person before, and is kept for them.
        <div className="space-y-6" hidden={organization.someoneElse}>
            <p className="text-sm">
                Pipelines that send the older release bot’s payload to <code>POST /internal/release</code> are
                taken with what is saved here. The route will be removed in version 0.5.
            </p>
            <p className="text-sm">
                Which project each repository belongs to is saved with <code>PUT /api/v1/legacy-release</code>
                .
            </p>
            <ErrorNote error={settings.error} />
            <SecretForm organization={organization} client={client} secret={settings.data.secret} />
        </div>
    )
}

/** One save at a time: whether it is running, went through, or what it failed on. */
function useSave(organization: PinnedOrganization) {
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const [state, setState] = useState<{ busy?: boolean; saved?: boolean; error?: unknown }>({})

    const save = async (send: () => Promise<unknown>) => {
        setState({ busy: true })

        try {
            await send()
            setState({ saved: true })
            // Whoever it was read for.
            await queryClient.invalidateQueries({ queryKey: ['older-release-route', organization.id] })
        } catch (error) {
            askAgain(error)
            setState({ error })
        }
    }

    return { ...state, save, edited: () => setState({}) }
}

/** What a refused save says, with each thing to fix. */
function Refused({ error }: { error: unknown }) {
    const errors =
        error instanceof ApiError && Array.isArray(error.body.errors)
            ? (error.body.errors as Array<{ pointer?: string; message?: string }>)
            : []

    return (
        <ErrorNote error={error}>
            {errors.length > 0 && (
                <ul className="mt-2 list-disc pl-6">
                    {errors.map(({ pointer, message }) => (
                        <li key={`${pointer} ${message}`}>{message}</li>
                    ))}
                </ul>
            )}
        </ErrorNote>
    )
}

const Saved = ({ saved }: { saved?: boolean }) =>
    saved ? (
        <p role="status" className="text-sm">
            Saved.
        </p>
    ) : null

function SecretForm({
    organization,
    client,
    secret
}: {
    organization: PinnedOrganization
    client: Api
    secret: LegacyReleaseSettings['secret']
}) {
    const [value, setValue] = useState('')
    const { busy, saved, error, save, edited } = useSave(organization)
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
        <form onSubmit={submit} className="space-y-3 rounded-md border p-4">
            {/* Nothing is typed while it saves: it would be lost, or be called saved. */}
            <fieldset disabled={busy || stopped} className="space-y-3">
                <legend className="font-semibold">Shared secret</legend>
                <p className="text-sm">
                    {secret
                        ? `Set (version ${secret.version}, changed ${new Date(secret.updatedAt).toLocaleString()}). Grant cannot show it again.`
                        : 'Not set. Every request is refused until it is.'}
                </p>
                <label className="block">
                    <span className="text-sm font-medium">New secret</span>
                    <input
                        type="password"
                        autoComplete="new-password"
                        className="mt-1 w-full rounded-md border px-3 py-2"
                        value={value}
                        required
                        onChange={(event) => {
                            setValue(event.target.value)
                            edited()
                        }}
                    />
                </label>
                <p className="text-sm">
                    At least 32 characters. It may be the one your pipelines already send. Saving needs a
                    recent sign-in.
                </p>
                <Button type="submit">Save secret</Button>
            </fieldset>
            <Refused error={error} />
            <Saved saved={saved} />
        </form>
    )
}
