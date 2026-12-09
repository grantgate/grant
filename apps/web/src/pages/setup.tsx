// SPDX-License-Identifier: Apache-2.0
// First-run setup (.plan/12 §3.1, D-12.24): check the token from the server log, sign in, add a passkey, name
// the first organization. The person who finishes becomes instance admin and its owner.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { api } from '../api.ts'
import { passkeyName, registerPasskey } from '../passkey.ts'
import { CHECK_ONCE, needsFreshSignIn, passkeyBlocker, setupStep } from '../setup-step.ts'
import { forgetSetupToken, slugify, takeSetupToken } from '../setup-token.ts'
import { signInErrorText } from '../sign-in-errors.ts'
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
    // A provider that refused sign-in sends the browser back here with `?error=` (12 §4.3).
    const [signInError] = useState(() => {
        const code = new URLSearchParams(window.location.search).get('error')

        return code ? new Error(signInErrorText(code)) : null
    })

    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const check = useQuery({
        queryKey: ['setup', token],
        queryFn: () => api.checkSetup(token as string),
        enabled: Boolean(token) && meta.data?.setupRequired === true,
        ...CHECK_ONCE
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

    const providers = meta.data?.auth?.providers ?? []
    const signIn = (
        <ProviderButtons
            providers={providers}
            busy={busy}
            onPick={(provider) =>
                run(async () => {
                    window.location.assign(await api.signInUrl(provider, '/setup', '/setup'))
                })
            }
        />
    )

    const blocked = passkeyBlocker({ secure: window.isSecureContext, hostname: window.location.hostname })

    switch (setupStep({ meta, token, check, me, passkeys })) {
        case 'connecting':
            return <Page title="Set up Grant">Connecting to the server…</Page>
        case 'server-error':
            return (
                <Page title="Set up Grant">
                    <ErrorNote error={meta.error ?? me.error} />
                </Page>
            )
        case 'already-set-up':
            return (
                <Page title="Grant is set up">
                    <p>This instance already has an admin.</p>
                    <Button onClick={() => navigate({ to: '/login' })}>Sign in</Button>
                </Page>
            )
        case 'no-token':
            return (
                <Page title="Set up Grant">
                    <p>
                        Open the setup link the server printed when it started. It looks like{' '}
                        <code>/setup#token=grant_setup_…</code>.
                    </p>
                </Page>
            )
        case 'token-error':
            return (
                <Page title="Set up Grant">
                    <ErrorNote error={check.error} />
                </Page>
            )
        case 'checking':
            return <Page title="Set up Grant">Checking the setup link…</Page>
        case 'sign-in':
            return (
                <Page title="Set up Grant">
                    <p>
                        Sign in. The account you use becomes the instance admin and owner of the first
                        organization.
                    </p>
                    {signIn}
                    <ErrorNote error={error ?? signInError} />
                </Page>
            )
        case 'passkeys-loading':
            return <Page title="Set up Grant">Checking your passkeys…</Page>
        case 'passkeys-error':
            return (
                <Page title="Set up Grant">
                    <ErrorNote error={passkeys.error} />
                    <Button disabled={passkeys.isFetching} onClick={() => passkeys.refetch()}>
                        Try again
                    </Button>
                </Page>
            )
        case 'add-passkey':
            if (blocked) {
                return (
                    <Page title="Passkeys cannot work here">
                        <ErrorNote error={new Error(blocked)} />
                    </Page>
                )
            }

            return (
                <Page title="Add a passkey">
                    <p>
                        Signed in as {me.data?.user.email}. The instance admin needs a passkey too, so a lost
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
                    {needsFreshSignIn(error) ? (
                        <>
                            <ErrorNote
                                error={
                                    new Error(
                                        'You signed in more than 5 minutes ago, so a passkey cannot be added yet. Sign in again, then add it.'
                                    )
                                }
                            />
                            {signIn}
                        </>
                    ) : (
                        <ErrorNote error={error} />
                    )}
                </Page>
            )
        case 'name-organization':
            break
    }

    const submit = (event: FormEvent) => {
        event.preventDefault()
        run(async () => {
            // The organization step shows only with a token (setupStep). The server also makes the new
            // organization the active one, so once this answers, setup is done.
            await api.finishSetup(token as string, { name, slug })
            forgetSetupToken(window.sessionStorage)
            // Not the token check: it is done, and the server limits how often it is asked. Refetching
            // never throws, so nothing here can leave the form up for a second, refused, try.
            queryClient.removeQueries({ queryKey: ['setup'] })
            await queryClient.resetQueries({ queryKey: ['meta'] })
            await queryClient.resetQueries({ queryKey: ['me'] })
            await navigate({ to: '/' })
        })
    }

    return (
        <Page title="Name your organization">
            <p>Signed in as {me.data?.user.email}.</p>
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
