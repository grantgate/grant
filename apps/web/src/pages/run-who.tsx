// SPDX-License-Identifier: Apache-2.0
// Who asked for a run or acted on it, and where from.

import { AgentIcon, ChatIcon, CodeIcon, GlobeIcon } from '@grantgate/ui'
import type { RunSource } from '../api.ts'
import { initials } from './release-row.tsx'

/** A person or another actor. `name` is null when Grant has none it may show. */
export interface Actor {
    id: string
    name: string | null
}

const MACHINES: Record<string, string> = {
    token: 'CI token',
    connection: 'A connection',
    system: 'Grant',
    run_token: 'The run'
}

/** A person's id is bare; that of anything else says what it is, as `token:<id>` does. */
const kindOf = ({ id }: Actor) => (id.includes(':') || id in MACHINES ? id.split(':')[0] : undefined)

/** Never an id: it says nothing to who reads it. */
export const nameOf = (who: Actor) => who.name ?? MACHINES[kindOf(who) ?? ''] ?? 'Someone'

/** Two tokens, or two unnamed people, read alike: the end of the id tells them apart. */
export const tailOf = (who: Actor) =>
    who.name === null && (!kindOf(who) || who.id.includes(':')) ? who.id.slice(-4) : undefined

/** A name, with the end of the id where the name alone does not tell two apart. */
export function Named({ who }: { who: Actor }) {
    const tail = tailOf(who)

    return (
        <>
            {nameOf(who)}
            {tail && <Tail tail={tail} />}
        </>
    )
}

/** The end of an id as it stands after a name. */
export function Tail({ tail }: { tail: string }) {
    return (
        <>
            <span className="text-ink-soft" aria-hidden="true">
                {' '}
                ·{tail}
            </span>
            <span className="sr">, id ending {tail}</span>
        </>
    )
}

export function Who({ who }: { who: Actor }) {
    const name = nameOf(who)
    const kind = kindOf(who)
    // The title has the id whole.
    const tail = tailOf(who)

    return (
        <>
            <span className={kind ? 'face face--machine' : 'face'} aria-hidden="true">
                {initials(name)}
            </span>
            <span className="who__name" title={tail && who.id}>
                {name}
                {tail && <Tail tail={tail} />}
            </span>
        </>
    )
}

const SOURCES: Record<RunSource, [Mark: typeof GlobeIcon, word: string]> = {
    web: [GlobeIcon, 'Web'],
    chat: [ChatIcon, 'Chat'],
    api: [CodeIcon, 'API'],
    agent: [AgentIcon, 'Agent']
}

export const sourceWord = (source: RunSource) => SOURCES[source][1]

export function Source({ source }: { source: RunSource }) {
    // One this page has not heard of, as a newer server may send, is said by its own word.
    const [Mark, word] = SOURCES[source] ?? [CodeIcon, source]

    return (
        <span className="who__source" title={word}>
            <Mark />
            <span className="sr">from {word}</span>
        </span>
    )
}
