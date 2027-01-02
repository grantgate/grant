// SPDX-License-Identifier: Apache-2.0
// Exporting a project (03 §21, 04 §17.1, 14 §2.4): its configuration in the envelope import reads, with a
// `${NAME}` placeholder where a value belongs to this installation or these people. Every connection
// becomes one (its id means nothing elsewhere); a channel's target, a person's email, a variable or a
// repository becomes one where the person exporting chooses, and always in a template, which must hold no
// one's address (14 D-14.10). Secrets go by name and description only: a document never holds their values.

import {
    EXPORT_VERSION,
    type ExportEnvelope,
    holdsSecretDefault,
    type PlaceholderDeclaration,
    REPO_EXECUTORS,
    targetIsSecretName
} from './export.ts'
import type { Segment } from './issues.ts'
import { cloneJson, walkJson } from './json.ts'
import { VAR_NAME } from './primitives.ts'
import type { ProjectConfig } from './schema.ts'
import { postsToWebhook, targetFault } from './target.ts'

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

/** Longest description import takes (`text(300)`): one written from many places is cut to fit. */
const MAX_DESCRIPTION = 300

const fit = (description: string) =>
    description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION - 1)}…` : description

export function buildExport(config: ProjectConfig, options: ExportOptions): BuiltExport {
    const document = cloneJson(config)
    const template = options.kind === 'grant.template'
    const choices = options.choices ?? {}
    const placeholders: Record<string, PlaceholderDeclaration> = {}
    const name = namer()

    // ── connections: one placeholder per connection, declared from every place that uses it ──
    type Capability = 'executor' | 'notifier' | 'source'
    const uses: Array<{
        id: string
        capability?: Capability
        kind?: string
        where: string
        set: (ref: string) => void
    }> = []

    for (const source of document.sources) {
        uses.push({
            id: source.connection,
            capability: 'source',
            kind: source.kind,
            where: `source ${source.id}`,
            set: (ref) => {
                source.connection = ref
            }
        })
    }

    for (const channel of document.channels) {
        if (channel.connection !== undefined) {
            uses.push({
                id: channel.connection,
                capability: 'notifier',
                kind: channel.kind,
                where: `channel ${channel.id}`,
                set: (ref) => {
                    channel.connection = ref
                }
            })
        }
    }

    for (const environment of document.environments) {
        const health = environment.health

        if ('connection' in health && health.connection !== undefined) {
            uses.push({
                id: health.connection,
                where: `the health check of environment ${environment.id}`,
                set: (ref) => {
                    health.connection = ref
                }
            })
        }
    }

    for (const action of document.actions) {
        const executor = action.executor

        if (executor.connection !== undefined) {
            uses.push({
                id: executor.connection,
                capability: 'executor',
                kind: executor.kind.split('.')[0],
                where: `action ${action.id}`,
                set: (ref) => {
                    executor.connection = ref
                }
            })
        }

        for (const input of action.inputs) {
            const remote = input.options?.remote

            if (remote?.connection !== undefined) {
                uses.push({
                    id: remote.connection,
                    where: `the options of input ${input.key} of action ${action.id}`,
                    set: (ref) => {
                        remote.connection = ref
                    }
                })
            }
        }
    }

    const byConnection = new Map<string, typeof uses>()

    for (const use of uses) {
        byConnection.set(use.id, [...(byConnection.get(use.id) ?? []), use])
    }

    for (const each of byConnection.values()) {
        // The kind any use names (a health check names none), and the capability only when every use that
        // names one agrees: a connection a source reads and an action dispatches with needs both.
        const connectorKind = each
            .map((use) => use.kind)
            .find((kind) => kind !== undefined && /^[a-z][a-z0-9_-]{0,39}$/.test(kind))
        const capabilities = new Set(each.flatMap((use) => (use.capability ? [use.capability] : [])))
        const [capability] = capabilities.size === 1 ? capabilities : []
        const placeholder = name(nameOf('CONNECTION', connectorKind ?? ''))
        const places = each.map((use) => use.where)
        const where =
            places.length > 3
                ? `${places.slice(0, 3).join(', ')} and ${places.length - 3} more`
                : places.join(', ')

        placeholders[placeholder] = {
            type: 'connection',
            ...(capability && { capability }),
            ...(connectorKind && { connectorKind }),
            description: fit(`The ${connectorKind ? `${connectorKind} ` : ''}connection used by ${where}`)
        }

        for (const use of each) {
            use.set(reference(placeholder))
        }
    }

    // A secret input's default never leaves, as a webhook URL never does (D-18).
    for (const action of document.actions) {
        for (const input of action.inputs) {
            if (holdsSecretDefault(input)) input.default = null
        }
    }

    // ── values the person chose, or every one a template must not carry ──
    for (const channel of document.channels) {
        // A URL or a token written as the target is a credential: what the channel does not take, in either
        // mode, never leaves, chosen or not.
        const faulted = targetFault(channel) !== undefined
        // The name of the secret holding a webhook URL: nothing to hide, and a value typed for it would be
        // the URL itself, its token in plain text.
        if (!faulted && targetIsSecretName(channel)) {
            continue
        }

        const credential = postsToWebhook(channel)

        if (!faulted && !credential && !template && !choices.channelTargets) {
            continue
        }

        const placeholder = name(nameOf('CHANNEL', channel.id, 'TARGET'))

        placeholders[placeholder] = {
            type: 'value',
            description: fit(
                credential
                    ? `The name of the secret holding the webhook URL channel ${channel.name ?? channel.id} posts to`
                    : `Where channel ${channel.name ?? channel.id} (${channel.kind}) posts`
            ),
            // A secret's name, never the URL: import refuses one that is not shaped as a name.
            ...(credential && { example: 'RELEASE_HOOK_URL', pattern: VAR_NAME.source }),
            multiple: false,
            optional: false
        }
        channel.target = reference(placeholder)
    }

    if (template || choices.users) {
        // One placeholder per list, for every email in it (`multiple`): whoever imports names their own
        // people, as many as they have, or none (`optional`). Lists of the same people share one only for
        // the same right, and it names every place: filling in who may run a button must not quietly make
        // the same people approvers of an environment.
        const lists = new Map<string, { placeholder: string; right: string; places: string[] }>()

        const people = (
            users: string[],
            right: 'run' | 'approve' | 'approve runs in',
            base: string,
            place: string
        ) => {
            if (users.length === 0) {
                return users
            }

            const key = JSON.stringify([right, ...[...users].sort()])
            let list = lists.get(key)

            if (!list) {
                list = { placeholder: name(base), right, places: [] }
                lists.set(key, list)
            }

            list.places.push(place)
            return [reference(list.placeholder)]
        }

        for (const action of document.actions) {
            action.guards.run.users = people(
                action.guards.run.users,
                'run',
                nameOf('RUNNERS', action.id),
                action.label
            )

            if (action.guards.approve) {
                action.guards.approve.users = people(
                    action.guards.approve.users,
                    'approve',
                    nameOf('APPROVERS', action.id),
                    action.label
                )
            }
        }

        for (const environment of document.environments) {
            const approvers = environment.policies.approvals.approvers

            if (approvers) {
                approvers.users = people(
                    approvers.users,
                    'approve runs in',
                    nameOf('ENV_APPROVERS', environment.id),
                    environment.name
                )
            }
        }

        for (const { placeholder, right, places } of lists.values()) {
            const where =
                places.length > 3
                    ? `${places.slice(0, 3).join(', ')} and ${places.length - 3} more`
                    : places.join(', ')

            placeholders[placeholder] = {
                type: 'value',
                description: fit(`The people who may ${right} ${where}, one email each`),
                format: 'email',
                multiple: true,
                optional: true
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
            const same = (repo: unknown) =>
                typeof repo === 'string' && repo.trim().toLowerCase() === source.repo.trim().toLowerCase()

            // Other sources of the same repository (on another connection, say): leaving the repository out
            // leaves it out everywhere, under the one placeholder.
            for (const other of document.sources) {
                if (other !== source && !repos.has(other.id) && same(other.repo)) {
                    other.repo = reference(placeholder)
                }
            }

            // The workflow actions that dispatch to the same repository (named in any case, as GitHub and
            // Gitea read it): left in, they would name it still, and after an import go on dispatching to it.
            for (const action of document.actions) {
                const config = action.executor.config as Record<string, unknown>

                if (REPO_EXECUTORS.includes(action.executor.kind) && same(config.repo)) {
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

/** A character of an address's local part, and of its domain. */
const LOCAL = /[\p{L}\p{N}._%+-]/u
const DOMAIN = /[\p{L}\p{N}._-]/u
/** Longest quoted local part read (`"ann smith"@acme.test`): an address's local part is at most 64. */
const MAX_QUOTED = 64
/** Longest owner read before `/name@ref`: more than any owner or organization name is. */
const MAX_OWNER = 100

/**
 * Whether the local part starting at `start` is the name of a bare `owner/name@ref` reference: `/` before
 * it, an owner before that, and nothing before the owner but the start or a separator. A path in a URL
 * (`https://dir.acme.test/people/ann@acme.test`) has more before its last `/`, so it is no reference.
 */
function isReference(text: string, start: number) {
    if (text[start - 1] !== '/') {
        return false
    }

    let owner = start - 1

    while (owner > 0 && start - owner <= MAX_OWNER && /[\w.-]/.test(text[owner - 1] as string)) {
        owner -= 1
    }

    return owner < start - 1 && (owner === 0 || /[\s"'`(<=,;:]/.test(text[owner - 1] as string))
}

/** A path after `host:` shaped as a repository's: `acme/shop`, `v3/org/project/repo`. */
const REPO_PATH = /^[\w.~-]+(?:\/[\w.~-]+)+\/?$/
/** How much of what follows `host:` is read to tell a remote's path: more than any path, bounded. */
const MAX_PATH = 255

/**
 * Whether `text` holds something shaped like an email address, read around each `@` only. A local part and
 * a domain hold no `@`, so the scans of two `@`s never cross and each character is read at most twice; the
 * path after a `:`, which may, is read no further than MAX_PATH. The work grows with the text, never with
 * its square, as a backtracking pattern's did. A git remote names a host and a
 * user on it, not someone's address: the user of an `ssh://` URL, and the scp form (`git@host:path`, or any
 * user with a path that ends in `.git`). An address followed by a colon and words or a path
 * (`ops@acme.test: they approve`, `ann@acme.test:oncall/primary`) is no remote.
 */
export function holdsAddress(written: string) {
    // `%40` is an `@` in a URL (`?user=ann%40acme.test`).
    const text = written.replace(/%40/gi, '@')

    for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
        let start = at

        if (text[at - 1] === '"') {
            // A quoted local part: back to its opening quote, near enough to be one and holding something
            // (`"@team.lead"` is a mention in quotes, not an address).
            let open = at - 2

            while (open >= 0 && at - open <= MAX_QUOTED && text[open] !== '"') {
                open -= 1
            }

            start = open >= 0 && text[open] === '"' && open < at - 2 ? open : at
        } else {
            while (start > 0 && LOCAL.test(text[start - 1] as string)) {
                start -= 1
            }
        }

        let end = at + 1

        while (end < text.length && DOMAIN.test(text[end] as string)) {
            end += 1
        }

        // A sentence's full stop is no part of the domain: dropped by index, as a pattern for trailing dots
        // would read a long run of them again from every start.
        let last = end

        while (last > at + 1 && text[last - 1] === '.') {
            last -= 1
        }

        const local = text.slice(start, at)
        const domain = text.slice(at + 1, last)
        const labels = domain.split('.')

        // A domain ends in a name of letters (`.test`, not `.rc1`), and is no version (`tool@1.0.0-beta.rc`);
        // a bare `owner/name@ref` is a reference (`uses: org/action@release.candidate`), not an address.
        if (
            local === '' ||
            labels.length < 2 ||
            !/^\p{L}{2,}$/u.test(labels[labels.length - 1] as string) ||
            /^\d+\.\d+/.test(domain) ||
            isReference(text, start)
        ) {
            continue
        }

        const ssh = /(?:git\+)?ssh:\/\/$/i.test(text.slice(Math.max(0, start - 10), start))
        const path =
            text[end] === ':'
                ? (/^[^\s,;"'`<>()]*/.exec(text.slice(end + 1, end + 1 + MAX_PATH))?.[0] ?? '')
                : null
        // The scp form: user `git` and a repository's path, or any user and a path that ends in `.git`.
        const scp =
            path !== null && ((local.toLowerCase() === 'git' && REPO_PATH.test(path)) || /\.git$/i.test(path))

        if (!ssh && !scp) {
            return true
        }
    }

    return false
}

/**
 * Where `value` holds what `matches` finds: in a string, or in a key of a record (a mapping or an executor's
 * config is keyed by whatever a person writes). Each place once, as the path to it.
 */
function placesWhere(value: unknown, matches: (text: string) => boolean): Segment[][] {
    const found: Segment[][] = []

    walkJson(value, (item, path) => {
        const key = path[path.length - 1]

        if ((typeof key === 'string' && matches(key)) || (typeof item === 'string' && matches(item))) {
            found.push([...path])
        }

        return undefined
    })

    return found
}

/**
 * Where a document still holds something shaped like an email address: a template must hold no one's
 * (14 D-14.10), and the fields buildExport replaces are not the only ones a person may write one in.
 */
export const addressesIn = (document: unknown) => placesWhere(document, holdsAddress)

/**
 * Where a document still names `text` (in any case, as a whole word: `acme/web` is not in `acme/web-admin`,
 * but is in `acme/web.git`),
 * as an export finds a repository it was asked to leave out still written somewhere it cannot replace.
 */
export function mentionsOf(document: unknown, text: string): Segment[][] {
    const escaped = text.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const word = new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.(?!git\\b)\\w)`, 'i')

    return escaped === '' ? [] : placesWhere(document, (each) => word.test(each))
}
