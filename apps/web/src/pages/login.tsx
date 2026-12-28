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
import { signInErrorText } from '../sign-in-errors.ts'
import { ErrorNote, ProviderButtons } from '../ui.tsx'

const RETURNS =
    /^\/(l\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|account\/passkeys|projects\/[A-Za-z0-9-]+\/runs\/[1-9]\d{0,9})$/

/**
 * Where to go after signing in: a chat link's own page, the passkeys page or a run (the address CI is given),
 * and nowhere else, as the address bar is anyone's to write.
 */
export const returnPath = (next: unknown) => (typeof next === 'string' && RETURNS.test(next) ? next : '/')

export function readLoginSearch(search: Record<string, unknown>): { next?: string; error?: string } {
    const next = returnPath(search.next)

    return {
        ...(next !== '/' && { next }),
        // What a provider's failed attempt comes back with.
        ...(typeof search.error === 'string' && { error: search.error })
    }
}

export function Login() {
    const { t } = useTranslation()
    const router = useRouter()
    const next = returnPath((useSearch({ strict: false }) as { next?: unknown }).next)
    const queryClient = useQueryClient()
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(() => {
        const code = new URLSearchParams(window.location.search).get('error')

        return code ? new Error(signInErrorText(code)) : null
    })
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })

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
    const passkey = meta.data?.auth?.passkey === true

    return (
        <Door title={t('signIn.title')} footer={<LocaleSwitch compact />}>
            {meta.isError && <ErrorNote error={meta.error} />}
            <ErrorNote error={error} />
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
                                    router.history.push(next)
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
                                        next === '/' ? undefined : `/login?next=${encodeURIComponent(next)}`

                                    window.location.assign(await api.signInUrl(provider, next, failed))
                                })
                            }
                        />
                    )}
                </>
            )}
        </Door>
    )
}
