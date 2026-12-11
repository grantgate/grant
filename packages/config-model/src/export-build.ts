// SPDX-License-Identifier: Apache-2.0
// Exporting a project (03 §21, 04 §17.1, 14 §2.4): its configuration in the envelope import reads, with a
// `${NAME}` placeholder where a value belongs to this installation or these people. Every connection
// becomes one (its id means nothing elsewhere); a channel's target, a person's email, a variable or a
// repository becomes one where the person exporting chooses, and always in a template, which must hold no
// one's address (14 D-14.10). Secrets go by name and description only: a document never holds their values.

import { EXPORT_VERSION, type ExportEnvelope, type PlaceholderDeclaration } from './export.ts'
import type { Segment } from './issues.ts'
import { cloneJson, walkJson } from './json.ts'
import type { ProjectConfig } from './schema.ts'

/** Which values become placeholders, besides connections, which always do. */
export interface ExportChoices {
    /** Each channel's target (a space, a channel, an address), except a webhook's, which names a secret. */
    channelTargets?: boolean
    /** Every list of people: `guards.run.users`, `guards.approve.users` and each environment's approvers. */
    users?: boolean
    /** The keys of the variables whose values become placeholders. */
    variables?: readonly string[]
    /** The ids of the sources whose repositories become placeholders. */
    repos?: readonly string[]
}

export interface ExportOptions {
    kind: ExportEnvelope['kind']
    grantVersion: string
    /** When it was exported, as an ISO 8601 time (from the Clock port). */
    exportedAt: string
    choices?: ExportChoices
    /** A template's (14 §2.2): required for one, left out of a project export. */
    metadata?: ExportEnvelope['metadata']
    docs?: ExportEnvelope['docs']
}

/** What import reads: the envelope of 03 §21.1. */
export interface BuiltExport {
    kind: ExportEnvelope['kind']
    exportVersion: number
    grantVersion: string
    exportedAt: string
    metadata?: ExportEnvelope['metadata']
    docs?: ExportEnvelope['docs']
    placeholders: Record<string, PlaceholderDeclaration>
    secrets: Array<{ name: string; description: string }>
    document: ProjectConfig
}

/** Longest placeholder name import takes. */
const MAX_NAME = 64

/** `CHANNEL_OPS_ALERTS_TARGET` from `CHANNEL`, `ops-alerts` and `TARGET`, within the 64 characters. */
function nameOf(prefix: string, id: string, suffix = '') {
    const middle = id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
    const tail = suffix ? `_${suffix}` : ''

    return `${prefix}${middle ? `_${middle}` : ''}`.slice(0, MAX_NAME - tail.length) + tail
}

/** Names given so far, so two places never share a name by accident. */
function namer() {
    const taken = new Set<string>()

    return (base: string) => {
        let name = base

        for (let next = 2; taken.has(name); next += 1) {
            const suffix = `_${next}`
            name = base.slice(0, MAX_NAME - suffix.length) + suffix
        }

        taken.add(name)
        return name
    }
}

const reference = (name: string) => `\${${name}}`

/**
 * A channel whose target names the secret that holds its incoming-webhook URL, not where it posts: a
 * `webhook` channel, or any other in webhook mode but email, whose target is its addresses in any mode
 * (03 §10.2, the connector SDK's ChannelTarget).
 */
export function targetIsSecretName(channel: { kind: string; mode?: string | undefined }) {
    return channel.kind === 'webhook' || (channel.mode === 'webhook' && channel.kind !== 'email')
}

export function buildExport(config: ProjectConfig, options: ExportOptions): BuiltExport {
    const document = cloneJson(config)
    const template = options.kind === 'grant.template'
    const choices = options.choices ?? {}
    const placeholders: Record<string, PlaceholderDeclaration> = {}
    const name = namer()

    // ── connections: one placeholder per connection, named after the kind of the place it is first used ──
    const connections = new Map<string, string>()

    function connection(
        id: string | undefined,
        use: { capability?: 'executor' | 'notifier' | 'source'; kind?: string; where: string }
    ) {
        if (id === undefined) {
            return undefined
        }

        let placeholder = connections.get(id)

        if (!placeholder) {
            const connectorKind = use.kind && /^[a-z][a-z0-9_-]{0,39}$/.test(use.kind) ? use.kind : undefined

            placeholder = name(nameOf('CONNECTION', connectorKind ?? ''))
            connections.set(id, placeholder)
            placeholders[placeholder] = {
                type: 'connection',
                ...(use.capability && { capability: use.capability }),
                ...(connectorKind && { connectorKind }),
                description: `The ${connectorKind ? `${connectorKind} ` : ''}connection ${use.where} uses`
            }
        }

        return reference(placeholder)
    }

    for (const source of document.sources) {
        source.connection = connection(source.connection, {
            capability: 'source',
            kind: source.kind,
            where: `source ${source.id}`
        }) as string
    }

    for (const channel of document.channels) {
        channel.connection = connection(channel.connection, {
            capability: 'notifier',
            kind: channel.kind,
            where: `channel ${channel.id}`
        })
    }

    for (const environment of document.environments) {
        if ('connection' in environment.health && environment.health.connection !== undefined) {
            environment.health.connection = connection(environment.health.connection, {
                where: `the health check of environment ${environment.id}`
            }) as string
        }
    }

    for (const action of document.actions) {
        if (action.executor.connection !== undefined) {
            action.executor.connection = connection(action.executor.connection, {
                capability: 'executor',
                kind: action.executor.kind.split('.')[0],
                where: `action ${action.id}`
            })
        }

        for (const input of action.inputs) {
            const remote = input.options?.remote

            if (remote?.connection !== undefined) {
                remote.connection = connection(remote.connection, {
                    where: `the options of input ${input.key} of action ${action.id}`
                })
            }
        }
    }

    // ── values the person chose, or every one a template must not carry ──
    if (template || choices.channelTargets) {
        for (const channel of document.channels) {
            // The name of the secret holding a webhook URL: nothing to hide, and a value typed for it would
            // be the URL itself, its token in plain text.
            if (targetIsSecretName(channel)) {
                continue
            }

            const placeholder = name(nameOf('CHANNEL', channel.id, 'TARGET'))

            placeholders[placeholder] = {
                type: 'value',
                description: `Where channel ${channel.name ?? channel.id} (${channel.kind}) posts`,
                multiple: false,
                optional: false
            }
            channel.target = reference(placeholder)
        }
    }

    if (template || choices.users) {
        // One placeholder per list, for every email in it (`multiple`): whoever imports names their own
        // people, as many as they have, or none (`optional`). Lists of the same people share one.
        const lists = new Map<string, string>()

        const people = (users: string[], base: string, description: string) => {
            if (users.length === 0) {
                return users
            }

            const key = JSON.stringify([...users].sort())
            let placeholder = lists.get(key)

            if (!placeholder) {
                placeholder = name(base)
                lists.set(key, placeholder)
                placeholders[placeholder] = {
                    type: 'value',
                    description,
                    format: 'email',
                    multiple: true,
                    optional: true
                }
            }

            return [reference(placeholder)]
        }

        for (const action of document.actions) {
            action.guards.run.users = people(
                action.guards.run.users,
                nameOf('RUNNERS', action.id),
                `The people who may run ${action.label}, one email each`
            )

            if (action.guards.approve) {
                action.guards.approve.users = people(
                    action.guards.approve.users,
                    nameOf('APPROVERS', action.id),
                    `The people who may approve ${action.label}, one email each`
                )
            }
        }

        for (const environment of document.environments) {
            const approvers = environment.policies.approvals.approvers

            if (approvers) {
                approvers.users = people(
                    approvers.users,
                    nameOf('ENV_APPROVERS', environment.id),
                    `The people who approve runs in ${environment.name}, one email each`
                )
            }
        }
    }

    const variables = new Set(choices.variables)

    for (const variable of document.variables) {
        if (variables.has(variable.key)) {
            const placeholder = name(nameOf('VAR', variable.key))

            placeholders[placeholder] = {
                type: 'value',
                description: `The value of variable ${variable.key}`,
                multiple: false,
                optional: false
            }
            variable.value = reference(placeholder)
        }
    }

    const repos = new Set(choices.repos)

    for (const source of document.sources) {
        if (repos.has(source.id)) {
            const placeholder = name(nameOf('REPO', source.id))

            placeholders[placeholder] = {
                type: 'value',
                description: `The ${source.kind} repository of source ${source.id}`,
                example: 'owner/name',
                multiple: false,
                optional: false
            }
            // The GitHub actions that dispatch to the same repository: left in, they would name it still,
            // and after an import go on dispatching to it.
            for (const action of document.actions) {
                const config = action.executor.config as Record<string, unknown>

                if (typeof config.repo === 'string' && config.repo.trim() === source.repo.trim()) {
                    config.repo = reference(placeholder)
                }
            }

            source.repo = reference(placeholder)
        }
    }

    return {
        kind: options.kind,
        exportVersion: EXPORT_VERSION,
        grantVersion: options.grantVersion,
        exportedAt: options.exportedAt,
        ...(options.metadata && { metadata: options.metadata }),
        ...(options.docs && { docs: options.docs }),
        placeholders,
        // Names and descriptions: the document never holds a secret's value (13).
        secrets: document.secrets.map((secret) => ({ name: secret.name, description: secret.description })),
        document
    }
}

/**
 * Something shaped like an email address, anywhere in a string. Not a git remote written the scp way
 * (`git@github.com:acme/shop.git`): its host is followed by `:`, which no address is.
 */
const ADDRESS = /[^\s@<>"'`(){}[\],;:]+@[^\s@<>"'`(){}[\],;:]+\.[A-Za-z]{2,}\b(?!:)/

/**
 * Where a document still holds something shaped like an email address: a template must hold no one's
 * (14 D-14.10), and the fields buildExport replaces are not the only ones a person may write one in.
 */
export function addressesIn(document: unknown): Segment[][] {
    const found: Segment[][] = []

    walkJson(document, (value, path) => {
        if (typeof value === 'string' && ADDRESS.test(value)) {
            found.push([...path])
        }

        return undefined
    })

    return found
}
