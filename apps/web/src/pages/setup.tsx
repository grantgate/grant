// SPDX-License-Identifier: Apache-2.0
// First-run setup (.plan/12 §3.1, D-12.24): check the token from the server log, sign in, add a passkey, name
// the first organization. The person who finishes becomes instance admin and its owner.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { api } from '../api.ts'
import { passkeyName, registerPasskey } from '../passkey.ts'
import { forgetSetupToken, slugify, takeSetupToken } from '../setup-token.ts'
import { Button, ErrorNote, Page, ProviderButtons } from '../ui.tsx'

export function Setup() {
    const [token] = useState(() =>
        takeSetupToken(window.location, window.sessionStorage, (url) =>
            window.history.replaceState(null, '', url)
        )
    )
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [name, setName] = useState('')
    const [slug, setSlug] = useState('')
    const [slugEdited, setSlugEdited] = useState(false)

    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const check = useQuery({
        queryKey: ['setup', token],
        queryFn: () => api.checkSetup(token as string),
        enabled: Boolean(token) && meta.data?.setupRequired === true,
        retry: false
    })
    const me = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: check.isSuccess })
    const passkeys = useQuery({
        queryKey: ['passkeys'],
        queryFn: api.passkeys,
        enabled: Boolean(me.data) && meta.data?.auth?.passkey === true
    })

    async function run(step: () => Promise<void>) {
        setBusy(true)
        setError(null)

        try {
            await step()
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    if (meta.isPending) {
        return <Page title="Set up Grant">Connecting to the server…</Page>
    }

    if (meta.isError) {
        return (
            <Page title="Set up Grant">
                <ErrorNote error={meta.error} />
            </Page>
        )
    }

    if (!meta.data.setupRequired) {
        return (
            <Page title="Grant is set up">
                <p>This instance already has an admin.</p>
                <Button onClick={() => navigate({ to: '/login' })}>Sign in</Button>
            </Page>
        )
    }

    if (!token) {
        return (
            <Page title="Set up Grant">
                <p>
                    Open the setup link printed in the server log when Grant started. It looks like{' '}
                    <code>/setup#token=grant_setup_…</code>.
                </p>
            </Page>
        )
    }

    if (check.isError) {
        return (
            <Page title="Set up Grant">
                <ErrorNote error={check.error} />
            </Page>
        )
    }

    if (check.isPending || me.isPending) {
        return <Page title="Set up Grant">Checking the setup link…</Page>
    }

    if (!me.data) {
        return (
            <Page title="Set up Grant">
                <p>
                    Sign in. The account you use becomes the instance admin and owner of the first
                    organization.
                </p>
                <ProviderButtons
                    providers={meta.data.auth?.providers ?? []}
                    busy={busy}
                    onPick={(provider) =>
                        run(async () => {
                            window.location.assign(await api.signInUrl(provider, '/setup'))
                        })
                    }
                />
                <ErrorNote error={error} />
            </Page>
        )
    }

    if (meta.data.auth?.passkey && passkeys.data?.length === 0) {
        return (
            <Page title="Add a passkey">
                <p>
                    Signed in as {me.data.user.email}. The instance admin needs a passkey too, so a lost
                    provider account cannot lock everyone out.
                </p>
                <Button
                    disabled={busy}
                    onClick={() =>
                        run(async () => {
                            await registerPasskey(api, passkeyName(navigator.userAgent))
                            await queryClient.invalidateQueries({ queryKey: ['passkeys'] })
                        })
                    }
                >
                    Add a passkey on this device
                </Button>
                <ErrorNote error={error} />
            </Page>
        )
    }

    const submit = (event: FormEvent) => {
        event.preventDefault()
        run(async () => {
            const { organization } = await api.finishSetup(token, { name, slug })

            await api.setActiveOrganization(organization.id)
            forgetSetupToken(window.sessionStorage)
            await queryClient.invalidateQueries()
            await navigate({ to: '/' })
        })
    }

    return (
        <Page title="Name your organization">
            <p>Signed in as {me.data.user.email}.</p>
            <form onSubmit={submit} className="space-y-4">
                <label className="block">
                    <span className="text-sm font-medium">Organization name</span>
                    <input
                        className="mt-1 w-full rounded-md border px-3 py-2"
                        value={name}
                        maxLength={100}
                        required
                        onChange={(event) => {
                            setName(event.target.value)

                            if (!slugEdited) {
                                setSlug(slugify(event.target.value))
                            }
                        }}
                    />
                </label>
                <label className="block">
                    <span className="text-sm font-medium">URL name</span>
                    <input
                        className="mt-1 w-full rounded-md border px-3 py-2"
                        value={slug}
                        maxLength={48}
                        pattern="[a-z0-9]+(-[a-z0-9]+)*"
                        required
                        aria-describedby="slug-help"
                        onChange={(event) => {
                            setSlug(event.target.value)
                            setSlugEdited(true)
                        }}
                    />
                    <span id="slug-help" className="text-xs">
                        Lowercase letters, digits and single hyphens, such as acme-platform.
                    </span>
                </label>
                <Button type="submit" disabled={busy}>
                    Finish setup
                </Button>
                <ErrorNote error={error} />
            </form>
        </Page>
    )
}
