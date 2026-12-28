// SPDX-License-Identifier: Apache-2.0
// First-run setup (.plan/12 §3.1, D-12.24): check the token from the server log, sign in, add a passkey, name
// the first organization. The person who finishes becomes instance admin and its owner.

import { Field, Button as UiButton } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { api } from '../api.ts'
import { Door } from '../door.tsx'
import { useLocale } from '../i18n.ts'
import { passkeyName, registerPasskey } from '../passkey.ts'
import { CHECK_ONCE, needsFreshSignIn, passkeyBlocker, setupStep } from '../setup-step.ts'
import { forgetSetupToken, slugify, useSetupToken } from '../setup-token.ts'
import { useSignInError } from '../sign-in-errors.ts'
import { Button, ErrorNote, ProviderButtons } from '../ui.tsx'

/** Where setup is. The link has been opened on any of these, and a server without passkeys asks for none. */
function Steps({ at, passkey }: { at: 'sign-in' | 'passkey' | 'name'; passkey: boolean }) {
    const steps = [
        ['link', 'Open the setup link'],
        ['sign-in', 'Sign in'],
        ...(passkey ? [['passkey', 'Add a passkey']] : []),
        ['name', 'Name your organization']
    ]
    const current = steps.findIndex(([id]) => id === at)

    return (
        <ol className="steps" aria-label="Setup steps">
            {steps.map(([id, label], index) => (
                <li
                    key={id}
                    className={index < current ? 'steps__done' : undefined}
                    aria-current={index === current ? 'step' : undefined}
                >
                    {label}
                    {index < current && <span className="sr">, done</span>}
                </li>
            ))}
        </ol>
    )
}

export function Setup() {
    const language = useLocale()
    const taken = useSetupToken()
    const token = taken.token
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [name, setName] = useState('')
    const [slug, setSlug] = useState('')
    const [slugEdited, setSlugEdited] = useState(false)
    // A provider that refused sign-in sends the browser back here with `?error=` (12 §4.3).
    const signInError = useSignInError()
    const [dismissed, setDismissed] = useState(false)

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
        setDismissed(true)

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

    const blockedStorage = !taken.kept ? (
        <ErrorNote
            error={
                new Error(
                    'This browser blocked keeping the setup link for a provider sign-in. Open the whole setup link again after signing in.'
                )
            }
        />
    ) : null
    const steps = (at: 'sign-in' | 'passkey' | 'name') => (
        <Steps at={at} passkey={meta.data?.auth?.passkey === true} />
    )
    const blocked = passkeyBlocker({ secure: window.isSecureContext, hostname: window.location.hostname })

    switch (setupStep({ meta, token, check, me, passkeys })) {
        case 'connecting':
            return <Door title="Set up Grant">Connecting to the server…</Door>
        case 'server-error':
            return (
                <Door title="Set up Grant">
                    <ErrorNote error={meta.error ?? me.error} />
                </Door>
            )
        case 'already-set-up':
            return (
                <Door title="Grant is set up">
                    <p>This instance already has an admin.</p>
                    <Button onClick={() => navigate({ to: '/login' })}>Sign in</Button>
                </Door>
            )
        case 'no-token':
            return (
                <Door title="Set up Grant">
                    <p>
                        Open the setup link the server printed when it started. It looks like{' '}
                        <code>/setup#token=grant_setup_…</code>.
                    </p>
                    {blockedStorage}
                    <ErrorNote key={language} error={signInError} />
                </Door>
            )
        case 'token-error':
            return (
                <Door title="Set up Grant">
                    <ErrorNote error={check.error} />
                </Door>
            )
        case 'checking':
            return <Door title="Set up Grant">Checking the setup link…</Door>
        case 'sign-in':
            return (
                <Door title="Set up Grant" steps={steps('sign-in')}>
                    {blockedStorage}
                    <p>
                        Sign in. The account you use becomes the instance admin and owner of the first
                        organization.
                    </p>
                    {signIn}
                    <ErrorNote key={language} error={error ?? (dismissed ? null : signInError)} />
                </Door>
            )
        case 'passkeys-loading':
            return (
                <Door title="Set up Grant" steps={steps('passkey')}>
                    Checking your passkeys…
                </Door>
            )
        case 'passkeys-error':
            return (
                <Door title="Set up Grant" steps={steps('passkey')}>
                    <ErrorNote error={passkeys.error} />
                    <Button disabled={passkeys.isFetching} onClick={() => passkeys.refetch()}>
                        Try again
                    </Button>
                </Door>
            )
        case 'add-passkey':
            if (blocked) {
                return (
                    <Door title="Passkeys cannot work here" steps={steps('passkey')}>
                        <ErrorNote error={new Error(blocked)} />
                    </Door>
                )
            }

            return (
                <Door title="Add a passkey" steps={steps('passkey')}>
                    <p>
                        Signed in as {me.data?.user.email}. The instance admin needs a passkey too, so a lost
                        provider account cannot lock everyone out.
                    </p>
                    <UiButton
                        variant="main"
                        size="l"
                        wide
                        disabled={busy}
                        onClick={() =>
                            run(async () => {
                                await registerPasskey(api, passkeyName(navigator.userAgent))
                                await queryClient.invalidateQueries({ queryKey: ['passkeys'] })
                            })
                        }
                    >
                        Add a passkey on this device
                    </UiButton>
                    {needsFreshSignIn(error) ? (
                        <>
                            <ErrorNote
                                error={
                                    new Error(
                                        'You signed in more than 5 minutes ago, so a passkey cannot be added yet. Sign in again, then add it.'
                                    )
                                }
                            />
                            {blockedStorage}
                            {signIn}
                        </>
                    ) : (
                        <ErrorNote error={error} />
                    )}
                </Door>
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
            forgetSetupToken(() => window.sessionStorage)
            // Not the token check: it is done, and the server limits how often it is asked. Refetching
            // never throws, so nothing here can leave the form up for a second, refused, try.
            queryClient.removeQueries({ queryKey: ['setup'] })
            await queryClient.resetQueries({ queryKey: ['meta'] })
            await queryClient.resetQueries({ queryKey: ['me'] })
            await navigate({ to: '/' })
        })
    }

    return (
        <Door title="Name your organization" steps={steps('name')}>
            <p>Signed in as {me.data?.user.email}.</p>
            <form onSubmit={submit} className="space-y-4">
                <Field
                    label="Organization name"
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
                <Field
                    label="URL name"
                    hint="Lowercase letters, digits and single hyphens, such as acme-platform."
                    className="font-mono"
                    value={slug}
                    maxLength={48}
                    pattern="[a-z0-9]+(-[a-z0-9]+)*"
                    required
                    onChange={(event) => {
                        setSlug(event.target.value)
                        setSlugEdited(true)
                    }}
                />
                <Button type="submit" disabled={busy}>
                    Finish setup
                </Button>
                <ErrorNote error={error} />
            </form>
        </Door>
    )
}
