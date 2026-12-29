// SPDX-License-Identifier: Apache-2.0
// Pages of the builder, and parts of one, that are chunks of their own. The router's lazy component reloads
// the window when a chunk cannot be fetched (offline, or a server upgraded since), and a reload drops what is
// not saved yet.

import { Button, ErrorIcon } from '@grantgate/ui'
import { useParams } from '@tanstack/react-router'
import { type ComponentType, createElement, useEffect, useState } from 'react'
import { i18n, useLocale } from '../i18n.ts'
import type { SectionForm } from './action-basics.tsx'

/** A page to be fetched: once, and again after that has failed. */
export function chunkOf<Props extends object = Record<never, never>>(
    load: () => Promise<ComponentType<Props>>
) {
    let asked: Promise<ComponentType<Props>> | undefined
    const chunk = {
        page: undefined as ComponentType<Props> | undefined,
        ask() {
            asked ??= load().then(
                (page) => {
                    chunk.page = page
                    return page
                },
                (error: unknown) => {
                    asked = undefined
                    throw error
                }
            )
            return asked
        },
        /** Asked for ahead; what it fails with is said by the page, when it is opened. */
        preload() {
            void chunk.ask().catch(() => {})
        }
    }

    return chunk
}

/** The page of a chunk, or why it is not there yet. */
export function Chunk<Props extends object = Record<never, never>>({
    of,
    props,
    what = 'page'
}: {
    of: ReturnType<typeof chunkOf<Props>>
    /** What the page takes, where it is a part of one. */
    props?: Props
    /** What it is called where it cannot be had. */
    what?: 'page' | 'section'
}) {
    useLocale()
    const [{ Page, failed }, setState] = useState(() => ({ Page: of.page, failed: false }))

    useEffect(() => {
        if (Page || failed) return

        let left = false
        of.ask().then(
            (page) => !left && setState({ Page: page, failed: false }),
            () => !left && setState({ Page: undefined, failed: true })
        )

        return () => {
            left = true
        }
    }, [of, Page, failed])

    if (Page) return createElement(Page, props as Props)
    if (!failed) return <p>{i18n.t('errors:chunk.loading')}</p>

    return (
        <div className="space-y-4">
            <p role="alert" className="fault">
                <ErrorIcon />
                <span>
                    {what === 'section'
                        ? i18n.t('errors:chunk.failedSection')
                        : i18n.t('errors:chunk.failedPage')}
                </span>
            </p>
            <Button onClick={() => setState({ Page: undefined, failed: false })}>
                {i18n.t('errors:chunk.tryAgain')}
            </Button>
        </div>
    )
}

export const environmentsChunk = chunkOf(() =>
    import('./environments.tsx').then((module) => module.ProjectEnvironments)
)

export const EnvironmentsPage = () => <Chunk of={environmentsChunk} />

export const releaseTypesChunk = chunkOf(() =>
    import('./release-types.tsx').then((module) => module.ProjectReleaseTypes)
)

export const ReleaseTypesPage = () => <Chunk of={releaseTypesChunk} />
export const releaseTypeChunk = chunkOf(() =>
    import('./release-type.tsx').then((module) => module.ProjectReleaseType)
)

export const ReleaseTypePage = () => <Chunk of={releaseTypeChunk} />

export const cardsChunk = chunkOf(() => import('./cards.tsx').then((module) => module.ProjectCards))

export const CardsPage = () => <Chunk of={cardsChunk} />

export const rulesChunk = chunkOf(() => import('./rules.tsx').then((module) => module.ProjectRules))

export const RulesPage = () => <Chunk of={rulesChunk} />
export const ruleChunk = chunkOf(() => import('./rule.tsx').then((module) => module.ProjectRule))

export const RulePage = () => <Chunk of={ruleChunk} />

export const variablesChunk = chunkOf(() =>
    import('./variables.tsx').then((module) => module.ProjectVariables)
)

export const VariablesPage = () => <Chunk of={variablesChunk} />

export const channelsChunk = chunkOf(() => import('./channels.tsx').then((module) => module.ProjectChannels))

export const ChannelsPage = () => <Chunk of={channelsChunk} />

/** On an action's page, its rules: what says them in words comes with them. */
export const actionRulesChunk = chunkOf<SectionForm>(() =>
    import('./action-rules.tsx').then((module) => module.RulesSection)
)

export const ActionRules = (props: SectionForm) => (
    <Chunk of={actionRulesChunk} props={props} what="section" />
)

export const accessChunk = chunkOf(() => import('./access.tsx').then((module) => module.ProjectAccess))

export const AccessPage = () => <Chunk of={accessChunk} what="page" />

export const auditChunk = chunkOf<{ project?: string }>(() =>
    import('./audit.tsx').then((module) => module.AuditPage)
)

export const AuditOrganizationPage = () => <Chunk of={auditChunk} what="page" />

export const AuditProjectPage = () => {
    const { project } = useParams({ from: '/projects/$project/audit' })

    return <Chunk of={auditChunk} props={{ project }} what="page" />
}
