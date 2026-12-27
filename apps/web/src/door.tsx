// SPDX-License-Identifier: Apache-2.0
// The page of someone who is not in yet: what to do on one side, on the other the places with the mark,
// whose line runs across them. On a phone the picture is a band above.

import { MARK_PATH, MarkIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { api } from './api.ts'

export function Door({ title, steps, children }: { title: string; steps?: ReactNode; children: ReactNode }) {
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })

    return (
        <main id="main" className="door">
            <div className="door__form">
                <p className="door__brand">
                    <MarkIcon />
                    Grant
                </p>
                <div className="door__in">
                    {steps}
                    <h1 className="title">{title}</h1>
                    {children}
                </div>
                <p className="door__foot">
                    <span>{window.location.host}</span>
                    {meta.data && <span>Grant {meta.data.version}, open source</span>}
                </p>
            </div>
            {/* A picture, not this server's environments. */}
            <div className="door__view" aria-hidden="true">
                <div data-place="cyan">Development</div>
                <div data-place="yellow">Staging</div>
                <div data-place="orange">Production</div>
                <svg className="door__mark" viewBox="0 0 24 24" aria-hidden="true">
                    <path d={MARK_PATH} />
                </svg>
            </div>
        </main>
    )
}
