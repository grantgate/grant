// SPDX-License-Identifier: Apache-2.0
// Small pieces the pages share, built from the components of packages/ui.

import { ErrorIcon, Note, Button as UiButton, WarnIcon } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type ApiError, api, type ConfigIssue, type LoginProvider } from './api.ts'
import { signInWithPasskey } from './passkey.ts'

export function Page({
    title,
    children,
    wide,
    broad
}: {
    /** Left out where the content writes its own heading. */
    title?: string
    children: ReactNode
    wide?: boolean
    /** As wide as the design lets a page be, for what stands side by side. */
    broad?: boolean
}) {
    const width = broad ? ' max-w-(--page)' : ''

    return (
        // Where the skip link of the frame lands.
        <main id="main" tabIndex={-1} className={`${wide ? 'page page--wide' : 'page'}${width}`}>
            {title !== undefined && <h1 className="title">{title}</h1>}
            <div className={title === undefined ? 'space-y-4' : 'mt-6 space-y-4'}>{children}</div>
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
        <UiButton variant="main" wide type={type} onClick={onClick} disabled={disabled}>
            {children}
        </UiButton>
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
        <div className="space-y-2">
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
        <Note tone="error" title={message ?? 'Something went wrong. Try again.'}>
            {hint && <p>{hint}</p>}
            {code === 'auth.step_up_required' && confirm && <ConfirmWithPasskey {...confirm} />}
            {/* A new tab, so that what the page holds stays. */}
            {code === 'auth.passkey_required' && (
                <p>
                    <a href="/account/passkeys" target="_blank" rel="noopener" className="underline">
                        Add a passkey
                    </a>
                </p>
            )}
            {children}
        </Note>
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
                <UiButton key={provider.id} size="l" wide onClick={() => onPick(provider)} disabled={busy}>
                    Continue with {provider.name}
                </UiButton>
            ))}
        </div>
    )
}

/** Errors or warnings of a configuration, each at its path. */
export function Issues({
    title,
    issues,
    whole = '(document)',
    tone
}: {
    title: string
    issues: ConfigIssue[]
    /** `care` for what may be passed over once read; otherwise it has to be mended. */
    tone?: 'care'
    /** What an issue with no path is about: the document, or (importing) the whole export. */
    whole?: string
}) {
    if (issues.length === 0) {
        return null
    }

    const Mark = tone === 'care' ? WarnIcon : ErrorIcon

    return (
        <section className={tone === 'care' ? 'issues issues--care' : 'issues'}>
            <h3 className="label">{title}</h3>
            <ul>
                {issues.map((issue, index) => (
                    // Two findings can read the same; their place in the list tells them apart.
                    // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole, never reordered
                    <li key={index}>
                        <Mark />
                        <span>
                            <code>{issue.path || whole}</code> {issue.message} <span>({issue.code})</span>
                        </span>
                    </li>
                ))}
            </ul>
        </section>
    )
}
