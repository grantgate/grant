// SPDX-License-Identifier: Apache-2.0
// Small pieces the sign-in and setup pages share, until packages/ui has its components (06).

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type ApiError, api, type ConfigIssue, type LoginProvider } from './api.ts'
import { signInWithPasskey } from './passkey.ts'

export function Page({ title, children, wide }: { title: string; children: ReactNode; wide?: boolean }) {
    return (
        <main className={`mx-auto px-6 py-16 ${wide ? 'max-w-4xl' : 'max-w-md'}`}>
            <h1 className="text-3xl font-bold tracking-tight">{title}</h1>
            <div className="mt-6 space-y-4">{children}</div>
        </main>
    )
}

export function Button({
    children,
    onClick,
    disabled,
    type = 'button'
}: {
    children: ReactNode
    onClick?: () => void
    disabled?: boolean
    type?: 'button' | 'submit'
}) {
    return (
        <button
            type={type}
            onClick={onClick}
            disabled={disabled}
            className="w-full rounded-md bg-brand px-4 py-2 font-medium text-white disabled:opacity-50"
        >
            {children}
        </button>
    )
}

/** What a confirmation is for: who the page is for, and what was refused. */
export interface Confirmation {
    userId: string
    /**
     * Called as the button is pressed, before the passkey is asked for: holds the page still and takes the
     * request that was refused. What it returns ends the hold, and sends that request when `confirmed`.
     */
    begin: () => (confirmed: boolean) => void
}

/** Whether the component is still on the page, for what comes after a wait. */
export function useShown() {
    const shown = useRef(false)

    useEffect(() => {
        shown.current = true

        return () => {
            shown.current = false
        }
    }, [])

    return shown
}

/** Confirms with a passkey in place (12 §6), then sends again what was refused, unless the page was left. */
export function ConfirmWithPasskey({ userId, begin }: Confirmation) {
    const queryClient = useQueryClient()
    const shown = useShown()
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const [busy, setBusy] = useState(false)
    const [failed, setFailed] = useState<string | null>(null)

    if (!meta.data?.auth?.passkey) {
        return null
    }

    const confirm = async () => {
        const end = begin()
        let confirmed = false
        setBusy(true)
        setFailed(null)

        try {
            await signInWithPasskey(api)
            // A read that left with the old cookie, one made as the prompt closed say, would be joined and
            // answer that nobody is signed in: it is dropped first.
            await queryClient.cancelQueries({ queryKey: ['me'] })
            const me = await queryClient.fetchQuery({ queryKey: ['me'], queryFn: api.me, staleTime: 0 })

            if (!me) {
                throw new Error(
                    'This browser is signed out now, so nothing was sent again. Sign in, then try again.'
                )
            }

            // With no session left, the passkey signs in whoever it belongs to.
            if (me.user.id !== userId) {
                throw new Error('That passkey signed in another account, so nothing was sent again.')
            }

            confirmed = true
        } catch (caught) {
            setFailed((caught as Error).message)
        } finally {
            setBusy(false)
            end(confirmed && shown.current)
        }
    }

    return (
        <div className="mt-2 space-y-2">
            <Button disabled={busy} onClick={confirm}>
                Confirm with your passkey
            </Button>
            {failed && <p role="alert">{failed}</p>}
        </div>
    )
}

/** What went wrong and what to do, read out to screen readers as it appears; `children` with it. */
export function ErrorNote({
    error,
    confirm,
    children
}: {
    error: unknown
    /** Offered where the refusal is for want of a confirmation. */
    confirm?: Confirmation
    children?: ReactNode
}) {
    if (!error) {
        return null
    }

    const { message, hint, code } = error as Partial<ApiError> & { message?: string }

    return (
        <div
            role="alert"
            className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-900 wrap-anywhere"
        >
            <p>{message ?? 'Something went wrong. Try again.'}</p>
            {hint && <p className="mt-1">{hint}</p>}
            {code === 'auth.step_up_required' && confirm && <ConfirmWithPasskey {...confirm} />}
            {/* A new tab, so that what the page holds stays. */}
            {code === 'auth.passkey_required' && (
                <p className="mt-1">
                    <a href="/account/passkeys" target="_blank" rel="noopener" className="underline">
                        Add a passkey
                    </a>
                </p>
            )}
            {children}
        </div>
    )
}

export function ProviderButtons({
    providers,
    onPick,
    busy
}: {
    providers: LoginProvider[]
    onPick: (provider: LoginProvider) => void
    busy: boolean
}) {
    if (providers.length === 0) {
        return (
            <p className="text-sm">
                No sign-in method is set up. Set GRANT_AUTH_GITHUB_CLIENT_ID and
                GRANT_AUTH_GITHUB_CLIENT_SECRET (or the Google or OIDC variables) on the server, restart it,
                then reload this page.
            </p>
        )
    }

    return (
        <div className="space-y-2">
            {providers.map((provider) => (
                <Button key={provider.id} onClick={() => onPick(provider)} disabled={busy}>
                    Continue with {provider.name}
                </Button>
            ))}
        </div>
    )
}

/** Errors or warnings of a configuration, each at its path. */
export function Issues({
    title,
    issues,
    whole = '(document)'
}: {
    title: string
    issues: ConfigIssue[]
    /** What an issue with no path is about: the document, or (importing) the whole export. */
    whole?: string
}) {
    if (issues.length === 0) {
        return null
    }

    return (
        <section>
            <h3 className="font-semibold">{title}</h3>
            <ul className="list-disc pl-6 text-sm">
                {issues.map((issue, index) => (
                    // Two findings can read the same; their place in the list tells them apart.
                    // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole, never reordered
                    <li key={index}>
                        <code>{issue.path || whole}</code> {issue.message} <span>({issue.code})</span>
                    </li>
                ))}
            </ul>
        </section>
    )
}
