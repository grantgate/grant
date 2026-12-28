// SPDX-License-Identifier: Apache-2.0
// Pages of the builder that are chunks of their own. The router's lazy component reloads the window when a
// chunk cannot be fetched (offline, or a server upgraded since), and a reload drops what is not saved yet.

import { Button, ErrorIcon } from '@grantgate/ui'
import { type ComponentType, useEffect, useState } from 'react'

/** A page to be fetched: once, and again after that has failed. */
export function chunkOf(load: () => Promise<ComponentType>) {
    let asked: Promise<ComponentType> | undefined
    const chunk = {
        page: undefined as ComponentType | undefined,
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
export function Chunk({ of }: { of: ReturnType<typeof chunkOf> }) {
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

    if (Page) return <Page />
    if (!failed) return <p>Loading…</p>

    return (
        <div className="space-y-4">
            <p role="alert" className="fault">
                <ErrorIcon />
                <span>
                    This page could not be loaded. Check your connection and try again. If Grant has just been
                    upgraded, reload this window once your changes are saved.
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
