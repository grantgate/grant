// SPDX-License-Identifier: Apache-2.0
// A person's passkeys (12 §6): they sign the person in and confirm changes that need it. Adding one beside
// another, or removing one, asks for a passkey first; the first one asks for a recent sign-in.

import { Button } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { useState } from 'react'
import { ApiError, api, apiFor } from '../api.ts'
import { passkeyName, registerPasskey } from '../passkey.ts'
import { passkeyBlocker } from '../setup-step.ts'
import { ErrorNote, Page } from '../ui.tsx'

const TITLE = 'Passkeys'

export function Passkeys() {
    const queryClient = useQueryClient()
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
    const [notice, setNotice] = useState<{ text: string; viewer: string | undefined } | null>(null)
    // The server refuses a change once the session is not this person's.
    const client = apiFor(undefined, viewer)

    // What one person was refused, or told, is not the next one's.
    if (failed && failed.viewer !== viewer) setFailed(null)
    if (notice && notice.viewer !== viewer) setNotice(null)

    async function run(step: () => Promise<unknown>, adds = false) {
        setBusy(true)
        setFailed(null)
        setNotice(null)

        try {
            await step()
            await queryClient.invalidateQueries({ queryKey: ['passkeys'] })
        } catch (error) {
            setFailed({ error: error as Error, step, viewer, adds })
        } finally {
            setBusy(false)
        }
    }

    if (me.isPending || meta.isPending) {
        return <Page title={TITLE}>Loading…</Page>
    }

    if (me.isError || meta.isError) {
        return (
            <Page title={TITLE}>
                <ErrorNote error={me.error ?? meta.error} />
            </Page>
        )
    }

    if (!me.data) {
        return <Navigate to="/login" />
    }

    if (!enabled) {
        return (
            <Page title={TITLE}>
                <p>
                    Passkeys are turned off on this server (GRANT_AUTH_PASSKEY=false). Ask whoever runs Grant
                    to turn them on.
                </p>
            </Page>
        )
    }

    const code = failed?.error instanceof ApiError ? failed.error.code : undefined
    const listed = passkeys.data
    const blocked = passkeyBlocker({ secure: window.isSecureContext, hostname: window.location.hostname })

    return (
        <Page title={TITLE} wide>
            <div className="toolbar">
                <p className="lede">
                    A passkey signs you in without a provider, and confirms changes that need it. Add one on
                    each device you use, so that losing one does not lock you out.
                </p>
                {!blocked && (
                    <Button
                        variant="main"
                        disabled={busy || confirming || !listed}
                        onClick={() =>
                            run(() => registerPasskey(client, passkeyName(navigator.userAgent)), true)
                        }
                    >
                        Add a passkey
                    </Button>
                )}
            </div>
            {blocked && (
                <p role="alert" className="help">
                    {blocked}
                </p>
            )}
            {passkeys.isError && <ErrorNote error={passkeys.error} />}
            {code === 'SESSION_NOT_FRESH' ? (
                <p role="alert" className="help">
                    Adding your first passkey needs a sign-in from the last 5 minutes.{' '}
                    <a href="/login?next=%2Faccount%2Fpasskeys" className="underline">
                        Sign in again
                    </a>
                    , then add it.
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
                                          setNotice({ text: 'Confirmed. Press Add a passkey again.', viewer })
                                      }
                                  }
                              }
                            : undefined
                    }
                />
            )}
            {notice && (
                <p role="status" className="help">
                    {notice.text}
                </p>
            )}
            {listed?.length === 0 && <p>You have no passkey yet.</p>}
            {listed && listed.length > 0 && (
                <ul className="rows">
                    {listed.map((passkey) => {
                        const name = passkey.name || 'Unnamed passkey'

                        return (
                            <li key={passkey.id}>
                                <span className="rows__main">
                                    {name}
                                    <span className="rows__under">
                                        Added {new Date(passkey.createdAt).toLocaleDateString()}
                                    </span>
                                </span>
                                <Button
                                    variant="danger"
                                    size="s"
                                    disabled={busy || confirming}
                                    onClick={() => {
                                        const last =
                                            listed.length === 1
                                                ? ' It is your only one: until you add another, you cannot confirm changes.'
                                                : ''

                                        if (window.confirm(`Remove ${name}?${last}`)) {
                                            void run(() => client.deletePasskey(passkey.id))
                                        }
                                    }}
                                >
                                    Remove <span className="sr">{name}</span>
                                </Button>
                            </li>
                        )
                    })}
                </ul>
            )}
            <p className="help">
                <Link to="/" className="underline">
                    Home
                </Link>
            </p>
        </Page>
    )
}
