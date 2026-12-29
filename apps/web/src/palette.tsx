// SPDX-License-Identifier: Apache-2.0
// The command palette (05 §15.1): where a person may go, by typing. It changes nothing, reads nothing until
// it is opened, and is a chunk the launcher asks for on the first opening.

import type { ReleaseStatus } from '@grantgate/config-model'
import { Button, CloseIcon, SearchIcon } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ApiError, api, apiFor, type Me } from './api.ts'
import { Dialog } from './dialog.tsx'
import type { FrameOrganization } from './frame-organization.ts'
import { organizationStopped, useAskAgainOnError } from './org-gate.tsx'
import { grouped, itemsOf, type PaletteItem } from './palette-items.ts'
import { useProjectPermissions } from './project-access.ts'
import { releaseStatusWord } from './status.tsx'
import { ErrorNote } from './ui.tsx'

const FILTER: { status: ReleaseStatus[] } = { status: ['ready', 'building'] }

export function CommandPalette({
    me,
    project,
    organization,
    onClose
}: {
    me: Me
    project: string | undefined
    organization: FrameOrganization | undefined
    onClose: () => void
}) {
    const [query, setQuery] = useState('')
    const [selected, setSelected] = useState<string>()
    const navigate = useNavigate()
    const pathname = useRouterState({ select: (state) => state.location.pathname })
    const field = useRef<HTMLInputElement>(null)
    const { t } = useTranslation()
    const id = useId()
    const listId = `${id}-hits`
    const org = organization?.id
    const viewer = organization?.viewer ?? me.user.id
    const client = useMemo(() => apiFor(org ?? '', viewer), [org, viewer])
    // The frame's reading of who is signed in, and whether the session ended since the page opened.
    const session = useQuery({ queryKey: ['me'], queryFn: api.me })
    const ended = session.data === null || (session.error instanceof ApiError && session.error.status === 401)
    const activeMe = session.data === undefined ? me : session.data
    // What OrgGate means by stopped: elsewhere, none, ended, or someone else: no reads of the pinned one.
    const stopped = organizationStopped(activeMe, organization, ended)
    const pinned = useMemo(
        () => ({
            id: org ?? '',
            name: organization?.name ?? '',
            viewer,
            client,
            stopped: stopped || project === undefined,
            sessionEnded: ended
        }),
        [org, organization, viewer, client, stopped, ended, project]
    )
    const access = useProjectPermissions(project ?? '', pinned)
    const accessSettled = access.state === 'known' || access.state === 'refused'
    const canDraft = access.state === 'known' && access.permissions?.includes('project.configure') === true
    const draftOn = !stopped && canDraft && org !== undefined && project !== undefined
    const projects = useQuery({
        queryKey: ['projects', org],
        queryFn: client.projects,
        enabled: !stopped && org !== undefined
    })
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const configured = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project as string),
        enabled: !stopped && org !== undefined && project !== undefined && accessSettled
    })
    const draft = useQuery({
        queryKey: ['draft', org, project],
        queryFn: () => client.draft(project as string),
        enabled: draftOn
    })
    const releases = useInfiniteQuery({
        queryKey: ['releases', org, project, 'latest', FILTER],
        queryFn: ({ pageParam }) => client.releases(project as string, FILTER, pageParam),
        initialPageParam: null as string | null,
        getNextPageParam: () => null,
        enabled: !stopped && org !== undefined && project !== undefined
    })
    useAskAgainOnError(projects.error)
    useAskAgainOnError(configured.error)
    useAskAgainOnError(draft.error)
    useAskAgainOnError(releases.error)

    // An answer held from an earlier visit is not this visit's: the draft may have moved since.
    const freshDraft = draftOn && draft.isSuccess && draft.isFetchedAfterMount
    const draftRead = freshDraft ? draft.data : undefined
    const draftNull = Boolean(freshDraft && draft.data === null)
    const draftError = draftOn && draft.isError
    const draftDoc = draftRead?.draft.document
    const publishedDoc = configured.isFetchedAfterMount ? configured.data?.document : undefined
    // The published document stands in for the draft only once the roles are known or refused.
    const configNeeded = !stopped && accessSettled && (!canDraft || draftNull || draftError)
    const document = draftDoc ?? (configNeeded ? publishedDoc : undefined)
    const asPublished = Boolean(!stopped && configNeeded && publishedDoc && document === publishedDoc)
    const latest = stopped ? [] : (releases.data?.pages[0]?.items ?? [])
    const items = useMemo(
        () =>
            itemsOf({
                me,
                project,
                organization: stopped ? undefined : org,
                projects: stopped ? [] : (projects.data ?? []),
                document: stopped ? undefined : document,
                releases: latest,
                projectPermissions: access.permissions ?? [],
                passkey: meta.data?.auth?.passkey === true,
                name: (key) => t(key),
                words: {
                    project: t('palette.thisProject'),
                    projects: t('palette.projects'),
                    elsewhere: t('palette.elsewhere'),
                    status: releaseStatusWord
                }
            }),
        [
            me,
            project,
            org,
            stopped,
            projects.data,
            document,
            latest,
            access.permissions,
            meta.data?.auth?.passkey,
            t
        ]
    )
    const drawn = useMemo(
        () =>
            grouped(items, query, project !== undefined, {
                project: t('palette.thisProject'),
                projects: t('palette.projects'),
                elsewhere: t('palette.elsewhere')
            }),
        [items, query, project, t]
    )
    const laid = useMemo(() => {
        const options: (PaletteItem & { at: number; optionId: string })[] = []
        const groups = drawn.map((group) => ({
            name: group.name,
            items: group.items.map((item) => {
                const at = options.length
                const each = { ...item, at, optionId: `${id}-${at}` }
                options.push(each)

                return each
            })
        }))

        return { groups, options }
    }, [drawn, id])
    const options = laid.options
    const current = options.length
        ? Math.max(
              0,
              options.findIndex((item) => item.id === selected)
          )
        : 0

    const composing = useRef(false)
    const openedAt = useRef(pathname)

    useEffect(() => {
        field.current?.focus()
    }, [])

    // The browser may move under the dialog (Back, a redirect): it closes rather than hang over another address.
    useEffect(() => {
        if (pathname !== openedAt.current) onClose()
    }, [pathname, onClose])

    const choose = (item: PaletteItem | undefined) => {
        if (!item) return
        onClose()
        void navigate({
            to: item.to,
            params: item.params as never,
            search: item.search as never
        })
    }
    const move = (to: number) => {
        const next = Math.max(0, Math.min(Math.max(0, options.length - 1), to))
        const target = options[next]
        setSelected(target?.id)
        const node = target ? globalThis.document.getElementById(target.optionId) : null
        if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
    }
    const loading = [
        ...(projects.isLoading && !stopped ? [t('palette.loadingProjects')] : []),
        ...(!stopped && project !== undefined && org !== undefined && access.state === 'loading'
            ? [t('palette.loadingAccess')]
            : []),
        ...(draftOn && (!draft.isFetchedAfterMount || draft.isLoading) ? [t('palette.loadingDraft')] : []),
        ...(!stopped &&
        configNeeded &&
        project !== undefined &&
        (!configured.isFetchedAfterMount || configured.isLoading)
            ? [t('palette.loadingConfig')]
            : []),
        ...(releases.isLoading && !stopped ? [t('palette.loadingReleases')] : [])
    ]
    const count = t('palette.resultCount', { count: options.length })
    const said = loading.length ? `${loading.join(' ')}${options.length ? ` ${count}` : ''}` : count
    const failures = [
        ...(projects.error && !stopped
            ? [{ what: 'palette.whatProjects' as const, error: projects.error }]
            : []),
        ...(!stopped && access.state === 'failed'
            ? [{ what: 'palette.whatAccess' as const, error: access.error }]
            : []),
        ...(!stopped && draftError ? [{ what: 'palette.whatDraft' as const, error: draft.error }] : []),
        ...(configNeeded && configured.error
            ? [{ what: 'palette.whatConfig' as const, error: configured.error }]
            : []),
        ...(releases.error && !stopped
            ? [{ what: 'palette.whatReleases' as const, error: releases.error }]
            : [])
    ]
    const retry = () => {
        if (projects.error && !stopped) void projects.refetch()
        if (!stopped && draftError) void draft.refetch()
        if (configNeeded && configured.error) void configured.refetch()
        if (releases.error && !stopped) void releases.refetch()
        if (!stopped && access.state === 'failed') access.again?.ask()
    }
    const nothing = query.trim()
        ? t('palette.nothingCalled', { query: query.trim() })
        : t('palette.nothingHere')

    return (
        <Dialog
            label={t('palette.searchOrGo')}
            className="palette"
            bodyClassName="palette__body"
            footerClassName="palette__foot"
            onClose={onClose}
            onCancel={(event) => {
                if (composing.current) event.preventDefault()
            }}
            actions={
                <span className="soft small">
                    <Trans
                        ns="common"
                        i18nKey="palette.keys"
                        components={{ up: <kbd />, down: <kbd />, enter: <kbd />, esc: <kbd /> }}
                    />
                </span>
            }
        >
            <section className="palette__find">
                <SearchIcon />
                <input
                    ref={field}
                    className="input"
                    role="combobox"
                    aria-label={t('palette.searchOrGo')}
                    aria-autocomplete="list"
                    aria-expanded={options.length > 0}
                    aria-controls={options.length > 0 ? listId : undefined}
                    aria-activedescendant={options.length > 0 ? options[current]?.optionId : undefined}
                    placeholder={t('palette.find')}
                    autoComplete="off"
                    spellCheck={false}
                    value={query}
                    onChange={(event) => {
                        setQuery(event.target.value)
                        setSelected(undefined)
                    }}
                    onCompositionStart={() => {
                        composing.current = true
                    }}
                    onCompositionEnd={() => {
                        composing.current = false
                    }}
                    onKeyDown={(event) => {
                        // An input method keeps every key it is composing, the native dialog's Escape as well.
                        if (composing.current || event.nativeEvent.isComposing) return
                        if (event.key === 'ArrowDown') {
                            event.preventDefault()
                            move(current + 1)
                        } else if (event.key === 'ArrowUp') {
                            event.preventDefault()
                            move(current - 1)
                        } else if (event.key === 'Home') {
                            event.preventDefault()
                            move(0)
                        } else if (event.key === 'End') {
                            event.preventDefault()
                            move(options.length - 1)
                        } else if (event.key === 'Enter') {
                            event.preventDefault()
                            choose(options[current])
                        } else if (event.key === 'Escape') {
                            event.preventDefault()
                            onClose()
                        }
                    }}
                />
                <button type="button" className="iconbtn" aria-label={t('palette.close')} onClick={onClose}>
                    <CloseIcon />
                </button>
            </section>
            <p className="palette__say soft" role="status">
                {said}
            </p>
            {asPublished && <p className="soft small">{t('palette.asPublished')}</p>}
            {failures.length > 0 && (
                <div className="palette__fault" role="alert">
                    {failures.map(({ what, error }) => (
                        <div key={what}>
                            <p className="soft small">{t('palette.couldNotRead', { what: t(what) })}</p>
                            <ErrorNote error={error} />
                        </div>
                    ))}
                    <Button size="s" onClick={retry}>
                        {t('palette.tryAgain')}
                    </Button>
                </div>
            )}
            {options.length === 0 ? (
                <div className="palette__none">
                    <p className="name big">{nothing}</p>
                    <p className="soft">{t('palette.findSentence')}</p>
                </div>
            ) : (
                <div className="palette__hits" role="listbox" id={listId} aria-label={t('palette.results')}>
                    {laid.groups.map((group) => (
                        <div key={group.name} className="palette__group">
                            <p className="soft small">{group.name}</p>
                            {group.items.map((item) => (
                                <Link
                                    key={item.optionId}
                                    id={item.optionId}
                                    role="option"
                                    aria-selected={item.at === current}
                                    to={item.to}
                                    params={item.params as never}
                                    search={item.search as never}
                                    className="palette__option"
                                    onMouseEnter={() => setSelected(item.id)}
                                    onClick={onClose}
                                    onFocus={() => setSelected(item.id)}
                                >
                                    <span className="palette__name">{item.label}</span>
                                    {item.hint && <span className="soft small">{item.hint}</span>}
                                </Link>
                            ))}
                        </div>
                    ))}
                </div>
            )}
        </Dialog>
    )
}
