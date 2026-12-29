// SPDX-License-Identifier: Apache-2.0
// A project's CI tokens (.plan/12 §7, D-12.27): create one for a pipeline, see when each was last used,
// revoke one. A new token is shown once; Grant keeps only its hash.

import type { CiTokenScope } from '@grantgate/config-model'
import { Button, Field, WarnIcon } from '@grantgate/ui'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { type FormEvent, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { type ApiTokenView, api, apiFor } from '../api.ts'
import { currentLocale, i18n } from '../i18n.ts'
import { useAskAgainWhenRefused } from '../org-gate.tsx'
import { ErrorNote, Page } from '../ui.tsx'

const LIFETIMES = [30, 90, 180, 365] as const

const when = (iso: string | null) =>
    iso
        ? new Intl.DateTimeFormat(currentLocale() === 'th' ? 'th-TH-u-ca-gregory' : 'en-GB', {
              dateStyle: 'medium',
              timeStyle: 'short'
          }).format(new Date(iso))
        : i18n.getFixedT(null, 'operate')('account.never')

/** A token made earlier may have `action.run`, which nothing takes from a token yet. */
const scopeShown = (scope: string) =>
    scope === ('action.run' satisfies CiTokenScope)
        ? i18n.getFixedT(null, 'operate')('account.scopeNoUse', { scope })
        : scope

function statusOf(token: ApiTokenView, now: number) {
    const t = i18n.getFixedT(null, 'operate')

    if (token.revokedAt) return t('account.revokedAt', { when: when(token.revokedAt) })

    return new Date(token.expiresAt).getTime() <= now
        ? t('account.expiredStatus')
        : t('account.expiresAt', { when: when(token.expiresAt) })
}

export function Tokens() {
    const { t } = useTranslation('operate')
    const { t: common } = useTranslation()
    const queryClient = useQueryClient()
    const [picked, setPicked] = useState<string | null>(null)
    const [name, setName] = useState('')
    const [days, setDays] = useState<number>(90)
    // Kept with its project: shown only while that project is the one picked.
    const [created, setCreated] = useState<{ token: string; name: string; project: string } | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [copyFault, setCopyFault] = useState(false)

    const me = useQuery({ queryKey: ['me'], queryFn: api.me })
    const askAgain = useAskAgainWhenRefused()
    // Who the page opened for. What is pressed here stays theirs, whoever signs in meanwhile.
    const viewer = useRef<string>(undefined)
    viewer.current ??= me.data?.user.id
    const client = apiFor(undefined, viewer.current)
    const allowed = me.data?.workingOrganizationId != null && me.data.permissions.includes('token.manage')
    const projects = useQuery({
        queryKey: ['projects', me.data?.workingOrganizationId],
        queryFn: api.projects,
        enabled: allowed
    })
    const project = picked ?? projects.data?.[0]?.id ?? null
    const tokens = useInfiniteQuery({
        queryKey: ['tokens', project],
        queryFn: ({ pageParam }) => api.tokens(project as string, pageParam),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (page) => page.nextCursor ?? undefined,
        enabled: project !== null
    })
    const listed = tokens.data?.pages.flatMap((page) => page.items)
    const [copied, setCopied] = useState(false)

    async function run(step: () => Promise<void>) {
        setBusy(true)
        setError(null)
        setCopyFault(false)

        try {
            await step()
        } catch (caught) {
            askAgain(caught)
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    if (me.isPending) {
        return <Page title={t('account.tokensTitle')}>{t('account.loading')}</Page>
    }

    if (me.isError) {
        return (
            <Page title={t('account.tokensTitle')}>
                <ErrorNote error={me.error} />
            </Page>
        )
    }

    if (!me.data) {
        return <Navigate to="/login" />
    }

    if (!me.data.workingOrganizationId) {
        return (
            <Page title={t('account.tokensTitle')}>
                <p>
                    <Trans
                        ns="operate"
                        i18nKey="account.chooseOrganizationFirst"
                        values={{
                            link: (
                                <Link to="/" className="underline">
                                    {common('homePage')}
                                </Link>
                            )
                        }}
                    />
                </p>
            </Page>
        )
    }

    if (!allowed) {
        return (
            <Page title={t('account.tokensTitle')}>
                <p>{t('account.manageTokensDenied')}</p>
            </Page>
        )
    }

    if (projects.isPending) {
        return <Page title={t('account.tokensTitle')}>{t('account.loadingProjects')}</Page>
    }

    if (projects.isError) {
        return (
            <Page title={t('account.tokensTitle')}>
                <ErrorNote error={projects.error} />
            </Page>
        )
    }

    if (projects.data.length === 0) {
        return (
            <Page title={t('account.tokensTitle')}>
                <p>
                    <Trans
                        ns="operate"
                        i18nKey="account.noProject"
                        values={{
                            link: (
                                <Link to="/projects" className="underline">
                                    {t('account.createProject')}
                                </Link>
                            )
                        }}
                    />
                </p>
            </Page>
        )
    }

    const submit = (event: FormEvent) => {
        event.preventDefault()
        run(async () => {
            const result = await client.createToken({
                project: project as string,
                name,
                scopes: ['release.create'] satisfies CiTokenScope[],
                expiresInDays: days
            })

            setCreated({ token: result.token, name: result.apiToken.name, project: project as string })
            setCopied(false)
            setName('')
            await queryClient.invalidateQueries({ queryKey: ['tokens', project] })
        })
    }

    return (
        <Page title={t('account.tokensTitle')} help="access.tokens" wide>
            <div className="control narrow">
                <label className="label" htmlFor="token-project">
                    {t('account.project')}
                </label>
                <select
                    id="token-project"
                    className="input"
                    value={project ?? ''}
                    // Not while a token is being made for the one picked.
                    disabled={busy}
                    onChange={(event) => {
                        setPicked(event.target.value)
                        setCreated(null)
                    }}
                >
                    {projects.data.map((each) => (
                        <option key={each.id} value={each.id}>
                            {each.name}
                            {each.archived && t('account.archived')}
                        </option>
                    ))}
                </select>
            </div>

            {created?.project === project && (
                <div role="status" className="note note--care">
                    <WarnIcon />
                    <div className="note__body">
                        <p className="note__title">{t('account.copyTokenTitle', { name: created.name })}</p>
                        <code className="break-all">{created.token}</code>
                        <div className="note__actions">
                            <Button
                                onClick={() =>
                                    run(async () => {
                                        // The clipboard needs a secure context (https or localhost).
                                        if (!navigator.clipboard) {
                                            setCopyFault(true)

                                            return
                                        }

                                        await navigator.clipboard.writeText(created.token)
                                        setCopied(true)
                                    })
                                }
                            >
                                {copied ? t('account.copied') : t('account.copy')}
                            </Button>
                            <Button onClick={() => setCreated(null)}>{t('account.done')}</Button>
                        </div>
                    </div>
                </div>
            )}

            <form onSubmit={submit} className="form">
                <h2 className="h">{t('account.newCiToken')}</h2>
                <p className="help">{t('account.ciTokenHelp')}</p>
                <Field
                    label={t('account.name')}
                    value={name}
                    maxLength={100}
                    required
                    placeholder={t('account.releasePipeline')}
                    onChange={(event) => setName(event.target.value)}
                />
                <div className="control">
                    <label className="label" htmlFor="token-days">
                        {t('account.expiresAfter')}
                    </label>
                    <select
                        id="token-days"
                        className="input"
                        value={days}
                        onChange={(event) => setDays(Number(event.target.value))}
                    >
                        {LIFETIMES.map((each) => (
                            <option key={each} value={each}>
                                {t('account.days', { count: each })}
                            </option>
                        ))}
                    </select>
                </div>
                <Button type="submit" variant="main" disabled={busy}>
                    {t('account.createToken')}
                </Button>
            </form>

            <ErrorNote error={copyFault ? new Error(t('account.cannotCopyToken')) : error} />

            {tokens.isError && <ErrorNote error={tokens.error} />}
            {listed && listed.length === 0 && <p className="help">{t('account.noTokens')}</p>}
            {listed && listed.length > 0 && (
                <table className="ledger">
                    <thead>
                        <tr>
                            <th scope="col">{t('account.tokenColumn')}</th>
                            <th scope="col">{t('account.may')}</th>
                            <th scope="col">{t('account.status')}</th>
                            <th scope="col">{t('account.lastUsed')}</th>
                            <th scope="col">
                                <span className="sr">{t('account.revokeAction')}</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {listed.map((token) => (
                            <tr key={token.id}>
                                <th scope="row">
                                    <span className="ledger__free">{token.name}</span>
                                    <code className="ledger__under">{token.display}</code>
                                </th>
                                <td data-label={t('account.may')}>
                                    {token.scopes.map(scopeShown).join(', ')}
                                </td>
                                <td data-label={t('account.status')}>{statusOf(token, Date.now())}</td>
                                <td data-label={t('account.lastUsed')}>{when(token.lastUsedAt)}</td>
                                <td className="ledger__end">
                                    {!token.revokedAt && (
                                        <Button
                                            variant="danger"
                                            size="s"
                                            disabled={busy}
                                            onClick={() => {
                                                if (
                                                    window.confirm(
                                                        t('account.revokeQuestion', {
                                                            name: token.name
                                                        })
                                                    )
                                                ) {
                                                    run(async () => {
                                                        await client.revokeToken(token.id)
                                                        await queryClient.invalidateQueries({
                                                            queryKey: ['tokens', project]
                                                        })
                                                    })
                                                }
                                            }}
                                        >
                                            {t('account.revokeAction')}{' '}
                                            <span className="sr">{token.name}</span>
                                        </Button>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {tokens.hasNextPage && (
                <Button disabled={tokens.isFetchingNextPage} onClick={() => tokens.fetchNextPage()}>
                    {t('account.showOlderTokens')}
                </Button>
            )}
        </Page>
    )
}
