// SPDX-License-Identifier: Apache-2.0
// Sign in with a provider or a passkey (12 §4.1). A provider's error comes back as `?error=…`.

import { Button, PasskeyIcon } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter, useSearch } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api.ts'
import { Door } from '../door.tsx'
import { LocaleSwitch } from '../locale-switch.tsx'
import { signInWithPasskey } from '../passkey.ts'
import { useSignInError } from '../sign-in-errors.ts'
import { ErrorNote, ProviderButtons } from '../ui.tsx'
import { RUN_INTENTS, readRunIntent } from './run-intent.ts'

// Of a query, only what Grant's own links carry, by name and value: never whatever was written.
const ORG = 'org=[A-Za-z0-9_-]{1,64}'
const INTENT = `intent=(${RUN_INTENTS.join('|')})`
const query = (pair: string) => `\\?(${pair})(&(${pair}))*`
const RETURNS = [
    /^\/(l\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|account\/passkeys)$/,
    new RegExp(`^/projects/[A-Za-z0-9-]+/runs/[1-9]\\d{0,9}(${query(`${INTENT}|${ORG}`)})?$`),
    // Releases only as a card links to them, with the organization.
    new RegExp(`^/projects/[A-Za-z0-9-]+/releases(/[A-Za-z0-9-]+)?${query(ORG)}$`)
]

/**
 * Where to go after signing in: a chat link's own page, the passkeys page, a run (the address CI is given) or
 * a page a card links to, and nowhere else, as the address bar is anyone's to write.
 */
export const returnPath = (next: unknown) =>
    typeof next === 'string' && RETURNS.some((page) => page.test(next)) ? next : '/'

/** Where to come back to from signing in, of the address a page was opened at. */
export function returnFrom(pathname: string, search: { intent?: unknown; org?: unknown }) {
    const intent = readRunIntent(search.intent)
    const pairs = [
        intent && `intent=${intent}`,
        typeof search.org === 'string' && `org=${search.org}`
    ].filter(Boolean)
    const whole = pairs.length > 0 ? returnPath(`${pathname}?${pairs.join('&')}`) : '/'

    return whole === '/' ? returnPath(pathname) : whole
}

export function readLoginSearch(search: Record<string, unknown>): { next?: string; error?: string } {
    const next = returnPath(search.next)

    return {
        ...(next !== '/' && { next }),
        // What a provider's failed attempt comes back with.
        ...(typeof search.error === 'string' && { error: search.error })
    }
}

/** The sign-in choices of the login page, for another page that needs them in place. */
export function SignInChoices({
    next,
    errorTo,
    onPasskeySignedIn
}: {
    /** Where a passkey sign-in goes, and the provider's callback address; a path, never a secret. */
    next: string
    /** Where a provider's refusal returns; the login page by default. */
    errorTo?: string
    /** Instead of going to `next` after a passkey sign-in, stay and let the page ask again. */
    onPasskeySignedIn?: () => void
}) {
    const { t } = useTranslation()
    const router = useRouter()
    const queryClient = useQueryClient()
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const providerError = useSignInError()
    const [dismissed, setDismissed] = useState(false)
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })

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
    const passkey = meta.data?.auth?.passkey === true

    return (
        <>
            {meta.isError && <ErrorNote error={meta.error} />}
            <ErrorNote error={error ?? (dismissed ? null : providerError)} />
            {meta.data && (
                <>
                    {passkey && (
                        <Button
                            variant="main"
                            size="l"
                            wide
                            disabled={busy}
                            onClick={() =>
                                run(async () => {
                                    await signInWithPasskey(api)
                                    // Forget everything cached before: the "nobody" Home saw before it sent us
                                    // here (or it sends us back), and anything of whoever used this tab before.
                                    await queryClient.resetQueries()
                                    if (onPasskeySignedIn) onPasskeySignedIn()
                                    else router.history.push(next)
                                })
                            }
                        >
                            <PasskeyIcon />
                            {t('signIn.passkey')}
                        </Button>
                    )}
                    {passkey && providers.length > 0 && <p className="or">{t('signIn.or')}</p>}
                    {/* With a passkey to press, having no provider is nothing to mend. */}
                    {(providers.length > 0 || !passkey) && (
                        <ProviderButtons
                            providers={providers}
                            busy={busy}
                            onPick={(provider) =>
                                run(async () => {
                                    const failed =
                                        errorTo ??
                                        (next === '/' ? undefined : `/login?next=${encodeURIComponent(next)}`)

                                    window.location.assign(await api.signInUrl(provider, next, failed))
                                })
                            }
                        />
                    )}
                </>
            )}
        </>
    )
}

export function Login() {
    const { t } = useTranslation()
    const next = returnPath((useSearch({ strict: false }) as { next?: unknown }).next)

    return (
        <Door title={t('signIn.title')} footer={<LocaleSwitch compact />}>
            <SignInChoices next={next} />
        </Door>
    )
}
