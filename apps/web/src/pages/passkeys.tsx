// SPDX-License-Identifier: Apache-2.0
// A person's passkeys (12 §6): they sign the person in and confirm changes that need it. Adding one beside
// another, or removing one, asks for a passkey first; the first one asks for a recent sign-in.

import { Button } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ApiError, api, apiFor } from '../api.ts'
import { currentLocale } from '../i18n.ts'
import { useAskAgainWhenRefused } from '../org-gate.tsx'
import { passkeyName, registerPasskey } from '../passkey.ts'
import { passkeyBlocker } from '../setup-step.ts'
import { ErrorNote, Page } from '../ui.tsx'

export function Passkeys() {
    const { t } = useTranslation('operate')
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const me = useQuery({ queryKey: ['me'], queryFn: api.me })
    const viewer = me.data?.user.id
    const enabled = meta.data?.auth?.passkey === true
    const passkeys = useQuery({
        queryKey: ['passkeys', viewer],
        queryFn: api.passkeys,
        enabled: enabled && viewer !== undefined
    })
    const [busy, setBusy] = useState(false)
    const [confirming, setConfirming] = useState(false)
    const [failed, setFailed] = useState<{
        error: Error
        step: () => Promise<unknown>
        /** Whom it was asked for. */
        viewer: string | undefined
        /** Whether it adds a passkey. */
        adds: boolean
    } | null>(null)
    const [notice, setNotice] = useState<{ viewer: string | undefined } | null>(null)
    // The server refuses a change once the session is not this person's.
    const client = apiFor(undefined, viewer)

    // What one person was refused, or told, is not the next one's. That someone else signed in is said to
    // whoever is here now.
    const switched = failed?.error instanceof ApiError && failed.error.code === 'auth.session_changed'
    if (failed && failed.viewer !== viewer && !switched) setFailed(null)
    if (notice && notice.viewer !== viewer) setNotice(null)

    async function run(step: () => Promise<unknown>, adds = false) {
        setBusy(true)
        setFailed(null)
        setNotice(null)

        try {
            await step()
            await queryClient.invalidateQueries({ queryKey: ['passkeys'] })
        } catch (error) {
            askAgain(error)
            // The list is the other person's now.
            if (error instanceof ApiError && error.code === 'auth.session_changed') {
                void queryClient.invalidateQueries({ queryKey: ['passkeys'] })
            }
            setFailed({ error: error as Error, step, viewer, adds })
        } finally {
            setBusy(false)
        }
    }

    if (me.isPending || meta.isPending) {
        return <Page title={t('account.passkeysTitle')}>{t('account.loading')}</Page>
    }

    if (me.isError || meta.isError) {
        return (
            <Page title={t('account.passkeysTitle')}>
                <ErrorNote error={me.error ?? meta.error} />
            </Page>
        )
    }

    if (!me.data) {
        return <Navigate to="/login" />
    }

    if (!enabled) {
        return (
            <Page title={t('account.passkeysTitle')} help="access.passkeys">
                <p>{t('account.passkeysOff')}</p>
            </Page>
        )
    }

    const code = failed?.error instanceof ApiError ? failed.error.code : undefined
    const listed = passkeys.data
    const blocked = passkeyBlocker({ secure: window.isSecureContext, hostname: window.location.hostname })

    return (
        <Page title={t('account.passkeysTitle')} help="access.passkeys" wide>
            <div className="toolbar">
                <p className="lede">{t('account.passkeysLede')}</p>
                {!blocked && (
                    <Button
                        variant="main"
                        disabled={busy || confirming || !listed}
                        onClick={() =>
                            run(() => registerPasskey(client, passkeyName(navigator.userAgent)), true)
                        }
                    >
                        {t('account.addPasskey')}
                    </Button>
                )}
            </div>
            {me.data && <p className="soft">{t('account.signedInAs', { email: me.data.user.email })}</p>}
            {blocked && (
                <p role="alert" className="help">
                    {blocked}
                </p>
            )}
            {passkeys.isError && <ErrorNote error={passkeys.error} />}
            {code === 'SESSION_NOT_FRESH' ? (
                <p role="alert" className="help">
                    <Trans
                        ns="operate"
                        i18nKey="account.firstPasskey"
                        values={{
                            link: (
                                <a href="/login?next=%2Faccount%2Fpasskeys" className="underline">
                                    {t('account.signInAgain')}
                                </a>
                            )
                        }}
                    />
                </p>
            ) : (
                <ErrorNote
                    error={failed?.error}
                    confirm={
                        failed
                            ? {
                                  userId: me.data.user.id,
                                  begin: () => {
                                      const refused = failed
                                      setConfirming(true)

                                      return (confirmed) => {
                                          setConfirming(false)
                                          if (!confirmed) return
                                          if (!refused.adds) return void run(refused.step)

                                          // Some browsers give a passkey prompt only to a press, and
                                          // confirming used this one up.
                                          setFailed(null)
                                          setNotice({ viewer })
                                      }
                                  }
                              }
                            : undefined
                    }
                />
            )}
            {notice && (
                <p role="status" className="help">
                    {t('account.confirmedAdd')}
                </p>
            )}
            {listed?.length === 0 && <p>{t('account.noPasskey')}</p>}
            {listed && listed.length > 0 && (
                <ul className="rows">
                    {listed.map((passkey) => {
                        const name = passkey.name || t('account.unnamedPasskey')

                        return (
                            <li key={passkey.id}>
                                <span className="rows__main">
                                    {name}
                                    <span className="rows__under">
                                        {t('account.addedOn', {
                                            date: new Intl.DateTimeFormat(
                                                currentLocale() === 'th' ? 'th-TH-u-ca-gregory' : 'en-GB'
                                            ).format(new Date(passkey.createdAt))
                                        })}
                                    </span>
                                </span>
                                <Button
                                    variant="danger"
                                    size="s"
                                    disabled={busy || confirming}
                                    onClick={() => {
                                        const last = listed.length === 1 ? t('account.onlyPasskey') : ''

                                        if (window.confirm(t('account.removePasskey', { name, last }))) {
                                            void run(() => client.deletePasskey(passkey.id))
                                        }
                                    }}
                                >
                                    {t('account.removeAction')} <span className="sr">{name}</span>
                                </Button>
                            </li>
                        )
                    })}
                </ul>
            )}
            <p className="help">
                <Link to="/" className="underline">
                    {t('account.home')}
                </Link>
            </p>
        </Page>
    )
}
