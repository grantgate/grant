// SPDX-License-Identifier: Apache-2.0
// Pages of the builder, and parts of one, that are chunks of their own. The router's lazy component reloads
// the window when a chunk cannot be fetched (offline, or a server upgraded since), and a reload drops what is
// not saved yet.

import { Button, ErrorIcon } from '@grantgate/ui'
import { type ComponentType, createElement, useEffect, useState } from 'react'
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
    what?: string
}) {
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
    if (!failed) return <p>Loading…</p>

    return (
        <div className="space-y-4">
            <p role="alert" className="fault">
                <ErrorIcon />
                <span>
                    This {what} could not be loaded. Check your connection and try again. If Grant has just
                    been upgraded, reload this window once your changes are saved.
                </span>
            </p>
            <Button onClick={() => setState({ Page: undefined, failed: false })}>Try again</Button>
        </div>
    )
}

export const rulesChunk = chunkOf(() => import('./rules.tsx').then((module) => module.ProjectRules))

export const RulesPage = () => <Chunk of={rulesChunk} />
export const ruleChunk = chunkOf(() => import('./rule.tsx').then((module) => module.ProjectRule))

export const RulePage = () => <Chunk of={ruleChunk} />

/** On an action's page, its rules: what says them in words comes with them. */
export const actionRulesChunk = chunkOf<SectionForm>(() =>
    import('./action-rules.tsx').then((module) => module.RulesSection)
)

export const ActionRules = (props: SectionForm) => (
    <Chunk of={actionRulesChunk} props={props} what="section" />
)
