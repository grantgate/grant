// SPDX-License-Identifier: Apache-2.0
// Small pieces the pages share, built from the components of packages/ui.

import { ErrorIcon, Note, Button as UiButton, WarnIcon } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type ApiError, api, type ConfigIssue, type LoginProvider } from './api.ts'
import { errorHint, errorHintLang, errorLang, errorQuoting, errorWord } from './error-text.ts'
import { HelpButton } from './help-button.tsx'
import type { HelpTopic } from './help-topics.ts'
import { signInWithPasskey } from './passkey.ts'
import { Finding, kept } from './said.tsx'

export function Page({
    title,
    help,
    children,
    wide,
    broad
}: {
    /** Left out where the content writes its own heading. */
    title?: string
    /** The text on the page as a whole: its `?` stands right after the heading. */
    help?: HelpTopic
    children: ReactNode
    wide?: boolean
    /** As wide as the design lets a page be, for what stands side by side. */
    broad?: boolean
}) {
    const width = broad ? ' max-w-(--page)' : ''

    return (
        // Where the skip link of the frame lands.
        <main id="main" tabIndex={-1} className={`${wide ? 'page page--wide' : 'page'}${width}`}>
            {title !== undefined &&
                (help ? (
                    <div className="helphead">
                        <h1 className="title">{title}</h1>
                        <HelpButton topic={help} name={title} />
                    </div>
                ) : (
                    <h1 className="title">{title}</h1>
                ))}
            <div className={title === undefined ? 'space-y-4' : 'mt-6 space-y-4'} data-help={help}>
                {children}
            </div>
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
    /** The caller is busy with another operation. */
    disabled?: boolean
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
export function ConfirmWithPasskey({ userId, begin, disabled }: Confirmation) {
    const { t } = useTranslation('errors')
    const queryClient = useQueryClient()
    const shown = useShown()
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const [busy, setBusy] = useState(false)
    const [failed, setFailed] = useState<
        { key: 'confirm.signedOut' | 'confirm.otherAccount' } | { error: unknown } | null
    >(null)

    if (!meta.data?.auth?.passkey) {
        return null
    }

    const confirm = async () => {
        if (busy || disabled) return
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
                setFailed({ key: 'confirm.signedOut' })
            } else if (me.user.id !== userId) {
                // With no session left, the passkey signs in whoever it belongs to.
                setFailed({ key: 'confirm.otherAccount' })
            } else {
                confirmed = true
            }
        } catch (caught) {
            setFailed({ error: caught })
        } finally {
            setBusy(false)
            end(confirmed && shown.current)
        }
    }

    return (
        <div className="space-y-2">
            <Button disabled={busy || disabled} onClick={confirm}>
                {t('confirm.button')}
            </Button>
            {failed && (
                <p role="alert" lang={'key' in failed ? undefined : errorLang(failed.error)}>
                    {'key' in failed ? t(failed.key) : (errorWord(failed.error) ?? String(failed.error))}
                </p>
            )}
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
    const { t } = useTranslation('errors')

    if (!error) {
        return null
    }

    const { code } = error as Partial<ApiError> & { message?: string }
    const word = errorWord(error)
    const lang = errorLang(error)
    const beside = errorHint(error)
    // What the dashboard says before the server's words, which may be in another language than its own.
    const { lead } = error as { lead?: string }
    const quoting = errorQuoting(error)
    const said = quoting ? (
        kept(quoting.words, quoting.field, quoting.english)
    ) : lang ? (
        <span lang={lang}>{word}</span>
    ) : (
        (word ?? t('unexpected'))
    )

    return (
        <Note
            tone="error"
            title={
                lead ? (
                    <>
                        {lead} {said}
                    </>
                ) : (
                    said
                )
            }
        >
            {beside && <p lang={errorHintLang(error)}>{beside}</p>}
            {code === 'auth.step_up_required' && confirm && <ConfirmWithPasskey {...confirm} />}
            {/* A new tab, so that what the page holds stays. */}
            {code === 'auth.passkey_required' && (
                <p>
                    <a href="/account/passkeys" target="_blank" rel="noopener" className="underline">
                        {t('addPasskey')}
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
    const { t } = useTranslation()

    if (providers.length === 0) {
        return <p className="text-sm">{t('signIn.noMethod')}</p>
    }

    return (
        <div className="space-y-2">
            {providers.map((provider) => (
                <UiButton key={provider.id} size="l" wide onClick={() => onPick(provider)} disabled={busy}>
                    {t('signIn.continueWith', { provider: provider.name })}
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
                            <code>{issue.path || whole}</code> <Finding issue={issue} />{' '}
                            <span>({issue.code})</span>
                        </span>
                    </li>
                ))}
            </ul>
        </section>
    )
}
