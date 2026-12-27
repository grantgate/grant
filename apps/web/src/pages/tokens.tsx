// SPDX-License-Identifier: Apache-2.0
// A project's CI tokens (.plan/12 §7, D-12.27): create one for a pipeline, see when each was last used,
// revoke one. A new token is shown once; Grant keeps only its hash.

import type { CiTokenScope } from '@grantgate/config-model'
import { Button, Field, WarnIcon } from '@grantgate/ui'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { type ApiTokenView, api } from '../api.ts'
import { ErrorNote, Page } from '../ui.tsx'

const LIFETIMES = [30, 90, 180, 365] as const

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never')

/** A token made earlier may have `action.run`, which nothing takes from a token yet. */
const scopeShown = (scope: string) =>
    scope === ('action.run' satisfies CiTokenScope) ? `${scope} (no use yet)` : scope

function statusOf(token: ApiTokenView, now: number) {
    if (token.revokedAt) {
        return `revoked ${when(token.revokedAt)}`
    }

    return new Date(token.expiresAt).getTime() <= now ? 'expired' : `expires ${when(token.expiresAt)}`
}

export function Tokens() {
    const queryClient = useQueryClient()
    const [picked, setPicked] = useState<string | null>(null)
    const [name, setName] = useState('')
    const [days, setDays] = useState<number>(90)
    // Kept with its project: shown only while that project is the one picked.
    const [created, setCreated] = useState<{ token: string; name: string; project: string } | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)

    const me = useQuery({ queryKey: ['me'], queryFn: api.me })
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

        try {
            await step()
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    if (me.isPending) {
        return <Page title="API tokens">Loading…</Page>
    }

    if (me.isError) {
        return (
            <Page title="API tokens">
                <ErrorNote error={me.error} />
            </Page>
        )
    }

    if (!me.data) {
        return <Navigate to="/login" />
    }

    if (!me.data.workingOrganizationId) {
        return (
            <Page title="API tokens">
                <p>
                    Choose the organization to work in on the{' '}
                    <Link to="/" className="underline">
                        home page
                    </Link>{' '}
                    first.
                </p>
            </Page>
        )
    }

    if (!allowed) {
        return (
            <Page title="API tokens">
                <p>
                    Only owners and admins of the organization can manage API tokens. Ask one of them for a
                    token.
                </p>
            </Page>
        )
    }

    if (projects.isPending) {
        return <Page title="API tokens">Loading projects…</Page>
    }

    if (projects.isError) {
        return (
            <Page title="API tokens">
                <ErrorNote error={projects.error} />
            </Page>
        )
    }

    if (projects.data.length === 0) {
        return (
            <Page title="API tokens">
                <p>
                    This organization has no project yet, and a CI token belongs to a project.{' '}
                    <Link to="/projects" className="underline">
                        Create a project
                    </Link>{' '}
                    first.
                </p>
            </Page>
        )
    }

    const submit = (event: FormEvent) => {
        event.preventDefault()
        run(async () => {
            const result = await api.createToken({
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
        <Page title="API tokens" wide>
            <div className="control narrow">
                <label className="label" htmlFor="token-project">
                    Project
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
                            {each.archived && ' (archived)'}
                        </option>
                    ))}
                </select>
            </div>

            {created?.project === project && (
                <div role="status" className="note note--care">
                    <WarnIcon />
                    <div className="note__body">
                        <p className="note__title">
                            Copy the token for {created.name} now. Grant keeps only a hash of it, so it cannot
                            show it again.
                        </p>
                        <code className="break-all">{created.token}</code>
                        <div className="note__actions">
                            <Button
                                onClick={() =>
                                    run(async () => {
                                        // The clipboard needs a secure context (https or localhost).
                                        if (!navigator.clipboard) {
                                            throw new Error(
                                                'This page cannot copy (it needs https). Select the token above and copy it yourself.'
                                            )
                                        }

                                        await navigator.clipboard.writeText(created.token)
                                        setCopied(true)
                                    })
                                }
                            >
                                {copied ? 'Copied' : 'Copy'}
                            </Button>
                            <Button onClick={() => setCreated(null)}>Done</Button>
                        </div>
                    </div>
                </div>
            )}

            <form onSubmit={submit} className="form">
                <h2 className="h">New CI token</h2>
                <p className="help">
                    A CI token announces releases. Starting a run takes a signed-in person.
                </p>
                <Field
                    label="Name"
                    value={name}
                    maxLength={100}
                    required
                    placeholder="release pipeline"
                    onChange={(event) => setName(event.target.value)}
                />
                <div className="control">
                    <label className="label" htmlFor="token-days">
                        Expires after
                    </label>
                    <select
                        id="token-days"
                        className="input"
                        value={days}
                        onChange={(event) => setDays(Number(event.target.value))}
                    >
                        {LIFETIMES.map((each) => (
                            <option key={each} value={each}>
                                {each} days
                            </option>
                        ))}
                    </select>
                </div>
                <Button type="submit" variant="main" disabled={busy}>
                    Create token
                </Button>
            </form>

            <ErrorNote error={error} />

            {tokens.isError && <ErrorNote error={tokens.error} />}
            {listed && listed.length === 0 && <p className="help">No token for this project yet.</p>}
            {listed && listed.length > 0 && (
                <table className="ledger">
                    <thead>
                        <tr>
                            <th scope="col">Token</th>
                            <th scope="col">May</th>
                            <th scope="col">Status</th>
                            <th scope="col">Last used</th>
                            <th scope="col">
                                <span className="sr">Revoke</span>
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
                                <td data-label="May">{token.scopes.map(scopeShown).join(', ')}</td>
                                <td data-label="Status">{statusOf(token, Date.now())}</td>
                                <td data-label="Last used">{when(token.lastUsedAt)}</td>
                                <td className="ledger__end">
                                    {!token.revokedAt && (
                                        <Button
                                            variant="danger"
                                            size="s"
                                            disabled={busy}
                                            onClick={() => {
                                                if (
                                                    window.confirm(
                                                        `Revoke ${token.name}? Pipelines using it stop working at once.`
                                                    )
                                                ) {
                                                    run(async () => {
                                                        await api.revokeToken(token.id)
                                                        await queryClient.invalidateQueries({
                                                            queryKey: ['tokens', project]
                                                        })
                                                    })
                                                }
                                            }}
                                        >
                                            Revoke <span className="sr">{token.name}</span>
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
                    Show older tokens
                </Button>
            )}
        </Page>
    )
}
