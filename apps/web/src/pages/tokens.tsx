// SPDX-License-Identifier: Apache-2.0
// A project's CI tokens (.plan/12 §7, D-12.27): create one for a pipeline, see when each was last used,
// revoke one. A new token is shown once; Grant keeps only its hash.

import { CI_TOKEN_SCOPES, type CiTokenScope } from '@grantgate/config-model'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { type ApiTokenView, api } from '../api.ts'
import { Button, ErrorNote, Page } from '../ui.tsx'

const LIFETIMES = [30, 90, 180, 365] as const
/** Every CI token announces releases; pressing buttons is opt-in (12 §7.3). */
const ANNOUNCE = 'release.create' satisfies CiTokenScope

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never')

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
    const [runActions, setRunActions] = useState(false)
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
                scopes: CI_TOKEN_SCOPES.filter((scope) => scope === ANNOUNCE || runActions),
                expiresInDays: days
            })

            setCreated({ token: result.token, name: result.apiToken.name, project: project as string })
            setCopied(false)
            setName('')
            await queryClient.invalidateQueries({ queryKey: ['tokens', project] })
        })
    }

    return (
        <Page title="API tokens">
            <label className="block">
                <span className="text-sm font-medium">Project</span>
                <select
                    className="mt-1 w-full rounded-md border px-3 py-2"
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
            </label>

            {created?.project === project && (
                <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
                    <p>
                        Copy the token for {created.name} now. Grant keeps only a hash of it, so it cannot
                        show it again.
                    </p>
                    <code className="mt-2 block break-all font-mono">{created.token}</code>
                    <div className="mt-2 flex gap-2">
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
            )}

            <form onSubmit={submit} className="space-y-3 rounded-md border p-4">
                <h2 className="font-semibold">New CI token</h2>
                <label className="block">
                    <span className="text-sm font-medium">Name</span>
                    <input
                        className="mt-1 w-full rounded-md border px-3 py-2"
                        value={name}
                        maxLength={100}
                        required
                        placeholder="release pipeline"
                        onChange={(event) => setName(event.target.value)}
                    />
                </label>
                <label className="flex items-center gap-2 text-sm">
                    <input
                        type="checkbox"
                        checked={runActions}
                        onChange={(event) => setRunActions(event.target.checked)}
                    />
                    Can also press buttons (action.run), not only announce releases
                </label>
                <label className="block">
                    <span className="text-sm font-medium">Expires after</span>
                    <select
                        className="mt-1 w-full rounded-md border px-3 py-2"
                        value={days}
                        onChange={(event) => setDays(Number(event.target.value))}
                    >
                        {LIFETIMES.map((each) => (
                            <option key={each} value={each}>
                                {each} days
                            </option>
                        ))}
                    </select>
                </label>
                <Button type="submit" disabled={busy}>
                    Create token
                </Button>
            </form>

            <ErrorNote error={error} />

            {tokens.isError && <ErrorNote error={tokens.error} />}
            {listed && listed.length === 0 && <p className="text-sm">No token for this project yet.</p>}
            {listed && listed.length > 0 && (
                <ul className="divide-y rounded-md border">
                    {listed.map((token) => (
                        <li key={token.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                            <div>
                                <p className="font-medium">{token.name}</p>
                                <p className="font-mono">{token.display}</p>
                                <p>
                                    {token.scopes.join(', ')} · {statusOf(token, Date.now())} · last used{' '}
                                    {when(token.lastUsedAt)}
                                </p>
                            </div>
                            {!token.revokedAt && (
                                <button
                                    type="button"
                                    className="rounded-md border px-3 py-1"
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
                                    Revoke {token.name}
                                </button>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            {tokens.hasNextPage && (
                <Button disabled={tokens.isFetchingNextPage} onClick={() => tokens.fetchNextPage()}>
                    Show older tokens
                </Button>
            )}
        </Page>
    )
}
