// SPDX-License-Identifier: Apache-2.0
// The secrets a configuration names, and what reads each. A value is never part of the configuration: the
// server asks the connection for it, the action's for `{{ secrets.NAME }}` in an HTTP request, the channel's
// for a webhook's address. The list under `secrets` only goes with an export.

import { targetIsSecretName, VAR_NAME } from '@grantgate/config-model'
import { parseTemplate } from '@grantgate/expression'
import type { ConnectionView } from './api.ts'
import { isObject, member } from './draft-document.ts'
import { textOf } from './environment-facts.ts'
import { type OwnerKind, owner, type Part, type Place, type Text, walk } from './variable-facts.ts'

/** Somewhere a secret is read, and the connection asked for it. */
export interface SecretReader extends Place {
    /** The connection's id as written; empty where none is chosen. */
    connection: string
    /** The name the server asks the connection for. */
    asked: string
}

export interface NamedSecret {
    name: string
    /** Whether the configuration lists it, as an export then names it. */
    listed: boolean
    description: string
    readers: SecretReader[]
}

export interface SecretUses {
    secrets: NamedSecret[]
    /** Where a secret may stand in what cannot be read. */
    unread: Place[]
}

/** The settings of an HTTP request that may read a secret (D-18): its headers, `auth.secret` and username. */
function takesSecrets({ part, path }: Text) {
    const [, , , , setting, name] = path

    return (
        part === 'settings' &&
        (setting === 'headers' || (setting === 'auth' && (name === 'secret' || name === 'username')))
    )
}

const objects = (list: unknown) => (Array.isArray(list) ? list.filter(isObject) : [])
/** Written as something else than a list of objects, so that not all of it can be read. */
const oddList = (list: unknown) => list !== undefined && !(Array.isArray(list) && list.every(isObject))
const oddObject = (value: unknown) => value !== undefined && value !== null && !isObject(value)
const oddText = (value: unknown) => value !== undefined && typeof value !== 'string'

/** The whole of a list, where something in it cannot be read. */
const whole = (kind: OwnerKind, part: Part): Place => ({
    owner: { kind, key: '', id: '', name: '', whole: true },
    part
})

/** Whether where an action runs is written so that a secret it names may not be seen. */
function oddSettings(executor: unknown) {
    if (oddObject(executor) || oddText(member(executor, 'kind'))) return true
    if (member(executor, 'kind') !== 'http.request') return false
    const config = member(executor, 'config')

    return [config, member(config, 'headers'), member(config, 'auth')].some(oddObject)
}

export function secretUses(document: unknown): SecretUses {
    const found = new Map<string, NamedSecret>()
    const { texts, unread: notRead } = walk(document)
    const unread: Place[] = notRead.filter(({ owner }) => owner.kind === 'action' && owner.whole)
    const named = (name: string) => {
        const secret = found.get(name) ?? { name, listed: false, description: '', readers: [] }
        found.set(name, secret)

        return secret
    }
    const listed = member(document, 'secrets')
    for (const item of objects(listed)) {
        const name = textOf(item.name)
        if (name) Object.assign(named(name), { listed: true, description: textOf(item.description) })
    }
    if (oddList(listed) || objects(listed).some((item) => !textOf(item.name))) {
        unread.push(whole('secret', 'settings'))
    }

    for (const action of objects(member(document, 'actions'))) {
        if (oddSettings(member(action, 'executor'))) {
            unread.push({ owner: owner('action', action, 'label', 'id'), part: 'settings' })
        }
    }
    for (const text of texts) {
        const { executor } = text
        if (member(executor, 'kind') !== 'http.request' || !takesSecrets(text)) continue
        const { ast } = parseTemplate(text.source)
        if (!ast) {
            unread.push(text)
            continue
        }
        const names = ast.parts.flatMap((part) =>
            part.kind === 'interpolation' && part.path[0] === 'secrets' && typeof part.path[1] === 'string'
                ? [part.path[1]]
                : []
        )
        for (const name of new Set(names)) {
            named(name).readers.push({
                owner: text.owner,
                part: text.part,
                connection: textOf(member(executor, 'connection')),
                asked: name
            })
        }
    }

    const channels = member(document, 'channels')
    if (oddList(channels)) unread.push(whole('channel', 'channel'))
    for (const channel of objects(channels)) {
        const [kind, mode] = [textOf(channel.kind), textOf(channel.mode)]
        // As publishing keeps it, and the server then asks for it: without the spaces around it.
        const target = textOf(channel.target).trim()
        const whose = owner('channel', channel, 'name', 'id')
        // Whether it posts to a webhook, so that its target names a secret.
        const webhook = targetIsSecretName({ kind, mode, target: 'NAME' })
        if (oddText(channel.kind) || oddText(channel.mode) || (webhook && oddText(channel.target))) {
            unread.push({ owner: whose, part: 'channel' })
        }
        // A placeholder still to be bound names none yet.
        if (!targetIsSecretName({ kind, mode, target }) || !VAR_NAME.test(target)) continue
        named(target).readers.push({
            owner: whose,
            part: 'channel',
            connection: textOf(channel.connection),
            asked: target
        })
    }

    return { secrets: [...found.values()], unread }
}

/** Whether the connection a reader asks holds the secret; `unknown` while the connections are not read. */
export function heldBy(reader: SecretReader, connections: readonly ConnectionView[] | undefined) {
    if (!reader.connection) return { state: 'none' } as const
    if (!connections) return { state: 'unknown' } as const
    const id = reader.connection.toLowerCase()
    const connection = connections.find((each) => each.id.toLowerCase() === id)
    if (!connection) return { state: 'gone' } as const
    const kept = connection.secrets.some((secret) => secret.name === reader.asked)

    return { state: kept ? 'kept' : 'missing', connection } as const
}

/** The name and connection a link to the Secrets list asks for: a channel gives one before its URL is set. */
export function readAskedSecret({ secret, connection }: Record<string, unknown>) {
    return {
        ...(typeof secret === 'string' && VAR_NAME.test(secret) && { secret }),
        ...(typeof connection === 'string' && connection !== '' && { connection })
    } as { secret?: string; connection?: string }
}
