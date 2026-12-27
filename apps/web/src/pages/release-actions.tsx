// SPDX-License-Identifier: Apache-2.0
// Running actions on a release (05 §6): what can be pressed in each environment and why not, and the form for
// what was pressed. The list advises; `POST /runs` decides, and nothing is sent until Run is pressed there.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type ActionOffer, type ActionPlace, ApiError, apiFor, type Me } from '../api.ts'
import { type PinnedOrganization, useAskAgainOnError, useAskAgainWhenRefused } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { isDanger, Notes, Place, Why } from './release-place.tsx'
import { READ_EVERY, tryAgain, waitAsAsked } from './release-runs.tsx'
import { AskedFor, RunForm } from './run-form.tsx'

/**
 * A new Idempotency-Key, as `POST /runs` wants one: a UUID. `crypto.randomUUID` needs a secure context, which
 * a dashboard served over plain HTTP is not.
 */
function newKey() {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const hex = Array.from(bytes, (byte, at) => {
        const value = at === 6 ? (byte & 0x0f) | 0x40 : at === 8 ? (byte & 0x3f) | 0x80 : byte

        return value.toString(16).padStart(2, '0')
    }).join('')

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

interface Shown {
    release: { id: string; tag: string; version: string; revision: number }
    /** The release's id as the page's address writes it, under which the page keeps what it read. */
    pageId: string
    project: { id: string; name: string }
    user: Me['user']
    organization: PinnedOrganization
}

/** What was pressed, as it was offered then. */
interface Open {
    environment: ActionPlace['environment']
    offer: ActionOffer
    /** One for each form opened, so that every try made from it starts one run. */
    key: string
    releaseRevision: number
    configRevisionId: string
    /** This form has started its run. */
    started?: true
}

const sameEnvironment = (a: ActionPlace['environment'], b: ActionPlace['environment']) =>
    (a?.id ?? null) === (b?.id ?? null)

export function ActionPanel({ release, pageId, project, user, organization }: Shown) {
    const { id: org, stopped } = organization
    // What may be pressed depends on who is looking.
    const actionsKey = ['release-actions', org, organization.viewer, release.id]
    const { data, error, isFetching, dataUpdatedAt } = useQuery({
        queryKey: actionsKey,
        queryFn: () => apiFor(org, organization.viewer).releaseActions(release.id),
        enabled: !stopped,
        staleTime: READ_EVERY,
        retry: tryAgain,
        refetchInterval: (query) => waitAsAsked(query.state.error)
    })
    useAskAgainOnError(error)
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const releaseKey = ['release', org, pageId]
    const readActions = () => void queryClient.invalidateQueries({ queryKey: actionsKey })
    const readRelease = () => void queryClient.invalidateQueries({ queryKey: releaseKey })
    const onChanged = () => {
        readActions()
        void queryClient.invalidateQueries({ queryKey: ['release-runs', org, release.id] })
    }
    const [open, setOpen] = useState<Open | null>(null)
    // A form that is sending, or waits for a passkey, must not be taken away: the other buttons wait.
    const [busy, setBusy] = useState(false)
    // The action whose form was closed, for the focus to go back to.
    const [returned, setReturned] = useState<{ environmentId: string | null; actionId: string } | null>(null)
    const panel = useRef<HTMLElement>(null)

    // What is pressed must be what the page shows: until the two reads are of one build, nothing is sent.
    const behind = data !== undefined && data.releaseRevision !== release.revision
    // Which of them is of the older build, and the build it is behind: each such pair is read again once.
    const lagging = !behind
        ? null
        : data.releaseRevision > release.revision
          ? `release ${data.releaseRevision}`
          : `actions ${release.revision}`
    useEffect(() => {
        if (lagging === null) return
        const queryKey = lagging.startsWith('release')
            ? ['release', org, pageId]
            : ['release-actions', org, organization.viewer, release.id]
        void queryClient.invalidateQueries({ queryKey })
    }, [lagging, queryClient, org, organization.viewer, release.id, pageId])
    const places = [...(data?.places ?? [])]

    // The form stays where it was opened, also when that environment is no longer listed.
    if (open && !places.some((place) => sameEnvironment(place.environment, open.environment))) {
        places.push({ environment: open.environment, blocked: null, actions: [] })
    }

    const listed = places.filter(
        (place) =>
            place.blocked ||
            place.actions.length > 0 ||
            (open && sameEnvironment(place.environment, open.environment))
    )
    // Said once for all buttons: it is the same for each.
    const forbidden = places
        .flatMap((place) => place.actions)
        .find((offer) => offer.blocked?.code === 'auth.forbidden')?.blocked

    const form = ({ environment, offer: pressed, key, started, ...then }: Open, place: ActionPlace) => {
        const offer = place.actions.find((each) => each.id === pressed.id)
        const now = offer ?? pressed
        const current = data as NonNullable<typeof data>
        const changed =
            !started &&
            (current.releaseRevision !== then.releaseRevision ||
                current.configRevisionId !== then.configRevisionId)

        return (
            <OpenForm key={key}>
                <AskedFor
                    action={now.label}
                    environment={environment}
                    release={release}
                    project={project}
                    requester={user}
                />
                <Notes offer={now} />
                {changed && (
                    <p role="alert" className="text-sm font-medium">
                        The release or the configuration has changed since you opened this. Look again before
                        you run it.
                    </p>
                )}
                <RunForm
                    asking={{
                        request: {
                            releaseId: release.id,
                            releaseRevision: release.revision,
                            actionId: now.id,
                            environmentId: environment?.id ?? null,
                            rev: current.configRevisionId
                        },
                        key,
                        confirm: now.confirm?.kind === 'dialog' ? now.confirm.headerValue : undefined,
                        words: now.confirm?.kind === 'typed' ? now.confirm : undefined,
                        warnings: now.warnings,
                        reasonRequired: now.reasonRequired,
                        danger: isDanger(now),
                        titled: true,
                        organizationId: organization.id,
                        viewerId: organization.viewer,
                        fields: now.inputs,
                        label: now.label,
                        tag: release.tag,
                        environment: environment?.name
                    }}
                    unavailable={
                        offer
                            ? undefined
                            : place.blocked
                              ? `${place.blocked.title}. ${place.blocked.detail}`
                              : 'That action is not available for this release any more.'
                    }
                    blockedWhy={
                        organization.stopped ? (
                            <p className="text-sm">This page stopped, so nothing can be sent from it.</p>
                        ) : behind ? (
                            <p className="text-sm">Waiting until the release is read again.</p>
                        ) : (
                            now.blocked && <Why blocked={now.blocked} />
                        )
                    }
                    mismatch="This form already asked for a run with what it held then. Look at the runs below, or close it and press the button again to ask for another."
                    readAt={dataUpdatedAt}
                    onRefused={(refusal) => {
                        askAgain(refusal)
                        // Told to wait: only what the buttons need is read again.
                        if (refusal instanceof ApiError && refusal.status === 429) {
                            readActions()
                        } else {
                            onChanged()
                            readRelease()
                        }
                    }}
                    onStarted={() => {
                        setOpen((held) => held && { ...held, started: true })
                        onChanged()
                    }}
                    onBusy={setBusy}
                    onClose={() => {
                        setOpen(null)
                        // Back to the button that opened it, or to the panel where that one is not listed
                        // any more.
                        if (offer) {
                            setReturned({ environmentId: environment?.id ?? null, actionId: pressed.id })
                        } else {
                            panel.current?.focus()
                        }
                    }}
                />
            </OpenForm>
        )
    }

    return (
        <section ref={panel} tabIndex={-1} aria-label="Actions" className="space-y-3">
            <div className="flex items-baseline justify-between">
                <h3 className="text-lg font-semibold">Actions</h3>
                <button
                    type="button"
                    className="text-sm underline disabled:opacity-50"
                    disabled={isFetching || organization.stopped}
                    onClick={() => {
                        onChanged()
                        readRelease()
                    }}
                >
                    Read again
                </button>
            </div>
            {!data && !error && !organization.stopped && <p>Reading what can be run…</p>}
            <ErrorNote error={error} />
            {behind && (
                <p role="status" className="text-sm">
                    The release on this page is another build than these actions are for. Buttons wait until
                    both are read again.
                </p>
            )}
            {data?.incomplete && (
                <p role="alert" className="text-sm">
                    {data.incomplete}
                </p>
            )}
            {forbidden && (
                <p id="actions-forbidden" className="text-sm">
                    <strong>{forbidden.title}.</strong> {forbidden.detail}
                </p>
            )}
            {/* What is missing may be all there is: then only that is said. */}
            {data && listed.length === 0 && !data.incomplete && (
                <p className="text-sm">
                    No action is offered for this release. A project builder sets actions up under
                    Configuration.
                </p>
            )}
            {listed.map((place) => {
                const mine = open && sameEnvironment(place.environment, open.environment) ? open : undefined
                // The form says itself why its action is gone, the environment's reason with it.
                const toldByForm =
                    mine && !mine.started && !place.actions.some((each) => each.id === mine.offer.id)

                return (
                    <Place
                        key={place.environment?.id ?? ''}
                        place={toldByForm ? { ...place, blocked: null } : place}
                        held={organization.stopped || behind || busy}
                        focus={
                            returned && returned.environmentId === (place.environment?.id ?? null)
                                ? returned.actionId
                                : null
                        }
                        onFocused={() => setReturned(null)}
                        onPress={(offer) => {
                            if (!data) return
                            // A focus still owed to a button is not to be taken from this form.
                            setReturned(null)
                            setOpen({
                                environment: place.environment,
                                offer,
                                key: newKey(),
                                releaseRevision: data.releaseRevision,
                                configRevisionId: data.configRevisionId
                            })
                        }}
                    >
                        {mine ? form(mine, place) : undefined}
                    </Place>
                )
            })}
        </section>
    )
}

/** Takes the focus the pressed button held, without being on the button that runs. */
function OpenForm({ children }: { children: ReactNode }) {
    const here = useRef<HTMLDivElement>(null)

    useEffect(() => here.current?.focus(), [])

    return (
        <div ref={here} tabIndex={-1} className="max-w-md space-y-3">
            {children}
        </div>
    )
}
