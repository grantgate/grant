// SPDX-License-Identifier: Apache-2.0
// Small pieces the sign-in and setup pages share, until packages/ui has its components (06).

import type { ReactNode } from 'react'
import type { ApiError, ConfigIssue, LoginProvider } from './api.ts'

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

/** What went wrong and what to do, read out to screen readers as it appears; `children` with it. */
export function ErrorNote({ error, children }: { error: unknown; children?: ReactNode }) {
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
            {/* A new tab, so that what the page holds stays. */}
            {code === 'auth.step_up_required' && (
                <p className="mt-1">
                    <a href="/login" target="_blank" rel="noopener" className="underline">
                        Sign in again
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
