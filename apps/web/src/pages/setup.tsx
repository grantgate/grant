// SPDX-License-Identifier: Apache-2.0
// First-run setup (.plan/12 §3.1, D-12.24): check the token from the server log, sign in, add a passkey, name
// the first organization. The person who finishes becomes instance admin and its owner.

import { Field, Button as UiButton } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ApiError, api, apiFor } from '../api.ts'
import { Door } from '../door.tsx'
import { useLocale } from '../i18n.ts'
import { useAskAgainWhenRefused } from '../org-gate.tsx'
import { passkeyName, registerPasskey } from '../passkey.ts'
import { CHECK_ONCE, needsFreshSignIn, passkeyBlocker, setupStep } from '../setup-step.ts'
import { forgetSetupToken, slugify, useSetupToken } from '../setup-token.ts'
import { useSignInError } from '../sign-in-errors.ts'
import { Button, ErrorNote, ProviderButtons } from '../ui.tsx'

/** Where setup is. The link has been opened on any of these, and a server without passkeys asks for none. */
function Steps({ at, passkey }: { at: 'sign-in' | 'passkey' | 'name'; passkey: boolean }) {
    const { t } = useTranslation('operate')
    const steps = [
        ['link', t('account.openSetupLink')],
        ['sign-in', t('account.signIn')],
        ...(passkey ? [['passkey', t('account.addPasskey')]] : []),
        ['name', t('account.nameOrganization')]
    ]
    const current = steps.findIndex(([id]) => id === at)

    return (
        <ol className="steps" aria-label={t('account.setupSteps')}>
            {steps.map(([id, label], index) => (
                <li
                    key={id}
                    className={index < current ? 'steps__done' : undefined}
                    aria-current={index === current ? 'step' : undefined}
                >
                    {label}
                    {index < current && <span className="sr">, {t('account.stepDone')}</span>}
                </li>
            ))}
        </ol>
    )
}

export function Setup() {
    const { t } = useTranslation('operate')
    const language = useLocale()
    const taken = useSetupToken()
    const token = taken.token
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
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

    // For the person the page says is signed in: owning the organization cannot be undone.
    const client = apiFor(undefined, me.data?.user.id)

    async function run(step: () => Promise<void>) {
        setBusy(true)
        setError(null)
        setDismissed(true)

        try {
            await step()
        } catch (caught) {
            askAgain(caught)
            // Someone else is signed in: their passkeys decide what comes next, not the ones read before.
            if (caught instanceof ApiError && caught.code === 'auth.session_changed') {
                void queryClient.invalidateQueries({ queryKey: ['passkeys'] })
            }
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

    const blockedStorage = !taken.kept ? <ErrorNote error={new Error(t('people.blockedSetupLink'))} /> : null
    const steps = (at: 'sign-in' | 'passkey' | 'name') => (
        <Steps at={at} passkey={meta.data?.auth?.passkey === true} />
    )
    const blocked = passkeyBlocker({ secure: window.isSecureContext, hostname: window.location.hostname })

    switch (setupStep({ meta, token, check, me, passkeys })) {
        case 'connecting':
            return <Door title={t('account.setUpGrant')}>{t('account.connecting')}</Door>
        case 'server-error':
            return (
                <Door title={t('account.setUpGrant')}>
                    <ErrorNote error={meta.error ?? me.error} />
                </Door>
            )
        case 'already-set-up':
            return (
                <Door title={t('account.grantSetUp')}>
                    <p>{t('account.alreadyAdmin')}</p>
                    <Button onClick={() => navigate({ to: '/login' })}>{t('account.signIn')}</Button>
                </Door>
            )
        case 'no-token':
            return (
                <Door title={t('account.setUpGrant')}>
                    <p>
                        <Trans
                            ns="operate"
                            i18nKey="account.openSetupInstruction"
                            values={{ sample: <code>/setup#token=grant_setup_…</code> }}
                        />
                    </p>
                    {blockedStorage}
                    <ErrorNote error={signInError} />
                </Door>
            )
        case 'token-error':
            return (
                <Door title={t('account.setUpGrant')}>
                    <ErrorNote error={check.error} />
                </Door>
            )
        case 'checking':
            return <Door title={t('account.setUpGrant')}>{t('account.checkingSetupLink')}</Door>
        case 'sign-in':
            return (
                <Door title={t('account.setUpGrant')} steps={steps('sign-in')}>
                    {blockedStorage}
                    <p>{t('account.signInSetup')}</p>
                    {signIn}
                    <ErrorNote key={language} error={error ?? (dismissed ? null : signInError)} />
                </Door>
            )
        case 'passkeys-loading':
            return (
                <Door title={t('account.setUpGrant')} steps={steps('passkey')}>
                    {t('account.checkingPasskeys')}
                </Door>
            )
        case 'passkeys-error':
            return (
                <Door title={t('account.setUpGrant')} steps={steps('passkey')}>
                    <ErrorNote error={passkeys.error} />
                    <Button disabled={passkeys.isFetching} onClick={() => passkeys.refetch()}>
                        {t('account.tryAgain')}
                    </Button>
                </Door>
            )
        case 'add-passkey':
            if (blocked) {
                return (
                    <Door title={t('account.passkeysCannotWork')} steps={steps('passkey')}>
                        <ErrorNote error={new Error(blocked)} />
                    </Door>
                )
            }

            return (
                <Door title={t('account.addPasskey')} steps={steps('passkey')}>
                    <p>
                        {t('account.signedInAs', { email: me.data?.user.email })} {t('account.adminPasskey')}
                    </p>
                    <UiButton
                        variant="main"
                        size="l"
                        wide
                        disabled={busy}
                        onClick={() =>
                            run(async () => {
                                await registerPasskey(client, passkeyName(navigator.userAgent))
                                await queryClient.invalidateQueries({ queryKey: ['passkeys'] })
                            })
                        }
                    >
                        {t('account.addPasskeyDevice')}
                    </UiButton>
                    {needsFreshSignIn(error) ? (
                        <>
                            <ErrorNote error={new Error(t('account.freshSignIn'))} />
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
            await client.finishSetup(token as string, { name, slug })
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
        <Door title={t('account.nameOrganization')} steps={steps('name')}>
            <p>{t('account.signedInAs', { email: me.data?.user.email })}</p>
            <form onSubmit={submit} className="space-y-4">
                <Field
                    label={t('account.organizationName')}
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
                    label={t('account.urlName')}
                    hint={t('account.urlHint')}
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
                    {t('account.finishSetup')}
                </Button>
                <ErrorNote error={error} />
            </form>
        </Door>
    )
}
