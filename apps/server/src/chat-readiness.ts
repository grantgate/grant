// SPDX-License-Identifier: Apache-2.0
// The answer to a message to the Chat app (11 §20.8): what is ready to release in the projects that route to
// that space (in a direct message with the app, in all of them), and for owners and admins which connection
// has a failing check. It is private, changes nothing, and the message's words are not read.
//
// Only a member of the connection's organization is shown anything, known by the email of a token Google
// signed for them (an add-on), of an address Google is the authority for. Known limit: Chat signs a token,
// not the body (D-11.23), so whoever holds a whole captured request can replay it, while its tokens live, with
// another space in it, and read for that person the ready tags of that space's projects: read-only, and no
// more than they may read in Grant.

import { connectionRefusal, type ProjectConfig, parseConfig } from '@grantgate/config-model'
import type { InteractionReply, NormalizedEvent } from '@grantgate/connector-sdk'
import { type Clock, grantPage } from '@grantgate/core'
import type {
    ConfigStore,
    ConnectionStore,
    InboundConnection,
    ProjectRoleStore,
    ProjectRow,
    ReleaseStore
} from '@grantgate/db'
import { errorFields } from './error-text.ts'
import { memberAccess, type OrgAuth } from './org-access.ts'
import { rateLimit } from './rate-limit.ts'

export type ReadinessReads = Pick<ConfigStore, 'listProjects' | 'listProjectsByChannel' | 'getPublished'> &
    Pick<ConnectionStore, 'getConnection' | 'listConnections'> &
    Pick<ProjectRoleStore, 'memberByVerifiedEmail'> &
    Pick<ReleaseStore, 'listReleases'>

export interface ReadinessOptions {
    store: ReadinessReads
    auth: Pick<OrgAuth, 'memberRole'>
    /** GRANT_BASE_URL. */
    baseUrl: string
    clock: Clock
    log: { error(fields: object, message: string): void }
    /** How long the reads may take before the answer says they could not be made. */
    readinessTimeoutMs?: number
}

type Message = Extract<NormalizedEvent, { type: 'interaction.message' }>

const TIMEOUT_MS = 5000
const ASKED_PER_MINUTE = 10
/** Projects looked at, by slug. */
const LOOKED_AT = 50
const SHOWN = 5
const RELEASES = 3
/** Lines, or names, of one kind of note. */
const NOTED = 5
const MAX_NAME = 80
/** Under Chat's limit for a message, with what its escaping adds. */
const MAX_TEXT = 3000

const UNKNOWN =
    'Grant cannot tell from this message who you are, so it shows releases only in Grant, once you sign in.'
const NOT_MEMBER =
    'No member of this organization has your email address. Ask an admin to invite it, then mention me again.'
const COULD_NOT_CHECK = 'Grant could not check this just now. Ask again in a moment, or open Grant.'
const CUT = 'Not everything fits here: open Grant for the rest.'

/** What hides, reorders or breaks a line: controls, formats (bidi, zero-width), separators. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu
/** Where Chat would make a link: at a scheme's `://`, and at a dot before what could end a domain. */
const LINKING = /:(?=\/\/)|[.\u3002\uFF0E\uFF61](?=\p{L})/gu

/**
 * A name from a tag or a configuration, as part of Grant's own message: on one line, not too long, and no
 * link. A zero-width space breaks a link without changing what people read.
 */
const short = (text: string) => {
    const shown = text.replace(HIDDEN, '')
    const characters = Array.from(shown)
    const cut = characters.length > MAX_NAME ? `${characters.slice(0, MAX_NAME - 1).join('')}…` : shown

    return cut.replace(LINKING, '$&\u200B')
}

/** The first few of `all`, and that there are more. */
const some = (all: readonly string[]) =>
    `${all.slice(0, NOTED).join(', ')}${all.length > NOTED ? ` and ${all.length - NOTED} more` : ''}`

function age(since: Date, now: Date) {
    const minutes = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 60_000))

    if (minutes < 1) return 'just now'
    if (minutes < 60) return `${minutes} min ago`
    if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ago`

    return `${Math.floor(minutes / (24 * 60))} days ago`
}

/** Within `ms` and before `signal` aborts, or undefined; `late` then tells the work to stop. */
async function within<T>(
    ms: number,
    signal: AbortSignal,
    work: (late: () => boolean) => Promise<T>
): Promise<T | undefined> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(ms)])

    if (stop.aborted) return undefined

    const given = new Promise<undefined>((resolve) => {
        stop.addEventListener('abort', () => resolve(undefined), { once: true })
    })

    return await Promise.race([work(() => stop.aborted), given])
}

/** The blocks that fit beside `notes`, which are always said, and whether some were left out. */
function fitted(blocks: readonly string[], notes: readonly string[]) {
    const kept: string[] = []
    let left = MAX_TEXT - [...notes, CUT].join('\n\n').length

    for (const block of blocks) {
        left -= block.length + 2
        if (left < 0) break
        kept.push(block)
    }

    const cut = kept.length < blocks.length

    return { text: [...kept, ...(cut ? [CUT] : []), ...notes].join('\n\n'), cut }
}

/** What a member is told. Reads only. */
async function report(
    { store, clock, log }: ReadinessOptions,
    connection: InboundConnection,
    space: string | undefined,
    mayFixConnections: boolean,
    late: () => boolean
) {
    const scope = { orgId: connection.orgId }
    // Of a space, only the projects with a channel to it are read: the limit is on those.
    const projects =
        space === undefined
            ? await store.listProjects(scope.orgId, { limit: LOOKED_AT + 1, unarchived: true })
            : await store.listProjectsByChannel(
                  scope.orgId,
                  { connectionId: connection.id, target: space },
                  LOOKED_AT + 1
              )
    // A project that may not use this connection is sent nothing through it, so nothing of it is told here.
    const limits = await store.getConnection(scope, connection.id)
    const allowed = projects
        .slice(0, LOOKED_AT)
        .filter(({ id }) => limits && !connectionRefusal(limits, id, 'not_judged'))
    const posting: { project: ProjectRow; block: string; idle: boolean }[] = []
    const unchecked: string[] = []

    // A channel nothing routes to is sent no card, so it says nothing of what a space is for.
    const posts = ({ channels, routing, actions, project }: ProjectConfig) => {
        if (space === undefined) return true

        const used = new Set([
            project.defaultChannel,
            ...routing.flatMap((route) => route.channels),
            ...actions.flatMap((action) => action.notify.flatMap((each) => each.channels))
        ])

        return channels.some(
            (channel) =>
                used.has(channel.id) &&
                channel.kind === 'google_chat' &&
                channel.connection === connection.id &&
                channel.target === space
        )
    }

    for (const project of allowed) {
        if (late()) return undefined

        try {
            const published = await store.getPublished(project.id)

            if (late()) return undefined
            if (!published) continue

            const { config } = parseConfig(published.document)

            if (!config) {
                unchecked.push(short(project.name))
                continue
            }
            if (!posts(config)) continue

            // One more than shown, to know whether there are others.
            const ready = await store.listReleases(scope, {
                projectId: project.id,
                statuses: ['ready'],
                limit: RELEASES + 1
            })

            if (late()) return undefined

            const lines = ready.slice(0, RELEASES).map((release) => {
                const type = config.releaseTypes.find(({ id }) => id === release.releaseTypeId)
                const since = age(release.readyAt ?? release.createdAt, clock.now())

                return `• ${short(release.tag)} (${short(type?.name ?? release.releaseTypeId)}, ${since})`
            })

            const block = [
                short(project.name),
                ...(lines.length > 0 ? lines : ['Nothing is ready.']),
                ...(ready.length > RELEASES ? ['More are ready in Grant.'] : [])
            ]

            posting.push({ project, block: block.join('\n'), idle: ready.length === 0 })
        } catch (error) {
            log.error(
                { connectionId: connection.id, projectId: project.id, ...errorFields(error) },
                'could not check a project for a message'
            )
            unchecked.push(short(project.name))
        }
    }

    // Those with something to release take the places first, so none is left out behind idle ones.
    const ordered = [...posting.filter(({ idle }) => !idle), ...posting.filter(({ idle }) => idle)]
    const shown = ordered.slice(0, SHOWN)
    const rest = ordered.slice(SHOWN)
    const notes: string[] = []
    const uncertain = unchecked.length > 0 || projects.length > LOOKED_AT

    if (shown.length === 0 && !uncertain) {
        const left =
            allowed.length < projects.length
                ? 'archived projects, and those that may not use this connection, are left out'
                : 'archived projects are left out'

        notes.push(
            space === undefined
                ? `No project has a published configuration yet (${left}).`
                : `No project posts cards to this space through this connection (${left}). To see its releases here, add this space as a channel in a project’s configuration, and use it in a route or as the default channel.`
        )
    }
    if (rest.length > 0) {
        const one = rest.length === 1

        notes.push(
            rest.every(({ idle }) => idle)
                ? `Nothing is ready in ${rest.length} more ${one ? 'project' : 'projects'}.`
                : `${rest.length} more ${one ? 'project is' : 'projects are'} not shown here: open Grant.`
        )
    }
    if (projects.length > LOOKED_AT) {
        notes.push(`Only the first ${LOOKED_AT} projects were checked: open Grant for the others.`)
    }
    if (unchecked.length > 0) notes.push(`Could not check: ${some(unchecked)}. Ask again, or open Grant.`)

    let unlisted = false

    if (mayFixConnections) {
        if (late()) return undefined

        try {
            const failing = (await store.listConnections(scope)).filter(({ status }) => status === 'error')

            notes.push(
                ...failing
                    .slice(0, NOTED)
                    .map(
                        ({ name }) =>
                            `Connection “${short(name)}” has a failing check. Open Connections in Grant to fix it.`
                    ),
                ...(failing.length > NOTED
                    ? [`More connections have failing checks: ${failing.length - NOTED}.`]
                    : [])
            )
        } catch (error) {
            log.error({ connectionId: connection.id, ...errorFields(error) }, 'could not list connections')
            notes.push('Could not check the connections.')
            unlisted = true
        }
    }

    const blocks = shown.map(({ block }) => block)
    const { text, cut } = fitted(blocks.length > 0 ? ['Ready to release', ...blocks] : [], notes)
    const whole = !cut && rest.length === 0 && !uncertain && !unlisted

    // The one project of the answer, where the answer is all about it.
    return { text, only: whole && shown.length === 1 ? shown[0]?.project : undefined }
}

/** Answers messages of one process: it counts how often each person asks. */
export function readiness(options: ReadinessOptions) {
    const { store, auth, clock, log } = options
    const asked = rateLimit({ max: ASKED_PER_MINUTE, windowMs: 60_000, clock })

    return async (
        connection: InboundConnection,
        event: Message,
        signal: AbortSignal
    ): Promise<InteractionReply> => {
        const { actor, channel } = event.context
        const linked = { baseUrl: options.baseUrl, orgId: connection.orgId }
        const all = { label: 'Open Grant', url: grantPage(linked, '/projects') }
        // In a direct message there is only the person, and no space to tell the projects by.
        const say = (text: string, link: { label: string; url: string } = all): InteractionReply => ({
            kind: event.direct ? 'message' : 'ephemeral',
            text,
            link
        })

        // The proof could not be looked at: asking again may do, where signing in would not be the answer.
        if (actor.identityUnavailable) return say(COULD_NOT_CHECK)
        if (!actor.identityProven || !actor.emailAuthoritative || !actor.email) {
            return say(actor.identityHint ? `${UNKNOWN} ${actor.identityHint}` : UNKNOWN)
        }
        if (!asked.take(`${connection.id}|${actor.externalId}`)) return say('Ask again in a minute.')

        const email = actor.email

        try {
            const ms = options.readinessTimeoutMs ?? TIMEOUT_MS
            const answer = await within(ms, signal, async (late) => {
                const userId = await store.memberByVerifiedEmail({ orgId: connection.orgId }, email)

                if (late()) return undefined

                // The web's own answer to who is a member, and so to who reads releases.
                const member = userId && (await memberAccess(auth, userId, connection.orgId))

                if (late()) return undefined
                if (!member) return say(NOT_MEMBER)

                const found = await report(
                    options,
                    connection,
                    event.direct ? undefined : (channel ?? ''),
                    member.permissions.has('org.connections.manage'),
                    late
                )

                if (!found) return undefined

                const { text, only } = found

                return say(
                    text,
                    only
                        ? {
                              label: 'Open releases',
                              // By id: a slug would name another project to who is in another organization.
                              url: grantPage(linked, `/projects/${encodeURIComponent(only.id)}/releases`)
                          }
                        : all
                )
            })

            if (answer) return answer
            log.error({ connectionId: connection.id }, 'could not answer a message in time')

            return say(COULD_NOT_CHECK)
        } catch (error) {
            log.error({ connectionId: connection.id, ...errorFields(error) }, 'could not answer a message')

            return say(COULD_NOT_CHECK)
        }
    }
}
