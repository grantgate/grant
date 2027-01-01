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

import { type ChatStrings, type Locale, strings } from '@grantgate/card-model'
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
import { spaceLocales } from './chat-locale.ts'
import { errorFields } from './error-text.ts'
import { memberAccess, type OrgAuth } from './org-access.ts'
import { rateLimit } from './rate-limit.ts'
import { within } from './within.ts'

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
    /** How long an answer waits to know its channel's language. */
    localeTimeoutMs?: number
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

/** The blocks that fit beside `notes`, which are always said, and whether some were left out. */
function fitted(blocks: readonly string[], notes: readonly string[], cutNote: string) {
    const kept: string[] = []
    let left = MAX_TEXT - [...notes, cutNote].join('\n\n').length

    for (const block of blocks) {
        left -= block.length + 2
        if (left < 0) break
        kept.push(block)
    }

    const cut = kept.length < blocks.length

    return { text: [...kept, ...(cut ? [cutNote] : []), ...notes].join('\n\n'), cut }
}

/** What a member is told. Reads only. */
async function report(
    { store, clock, log }: ReadinessOptions,
    connection: InboundConnection,
    space: string | undefined,
    mayFixConnections: boolean,
    late: () => boolean,
    t: ChatStrings['message']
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
                const waited = clock.now().getTime() - (release.readyAt ?? release.createdAt).getTime()
                const since = t.age(Math.max(0, Math.floor(waited / 60_000)))

                return `• ${short(release.tag)} (${short(type?.name ?? release.releaseTypeId)}, ${since})`
            })

            const block = [
                short(project.name),
                ...(lines.length > 0 ? lines : [t.nothingReady]),
                ...(ready.length > RELEASES ? [t.moreReady] : [])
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
        const someMayNot = allowed.length < projects.length

        notes.push(space === undefined ? t.noProject(someMayNot) : t.noProjectHere(someMayNot))
    }
    if (rest.length > 0) {
        notes.push(rest.every(({ idle }) => idle) ? t.restIdle(rest.length) : t.restNotShown(rest.length))
    }
    if (projects.length > LOOKED_AT) notes.push(t.onlyFirst(LOOKED_AT))
    if (unchecked.length > 0) {
        const names = unchecked.slice(0, NOTED).join(', ')
        const more = unchecked.length - NOTED

        notes.push(t.couldNotCheckThese(more > 0 ? t.andMore(names, more) : names))
    }

    let unlisted = false

    if (mayFixConnections) {
        if (late()) return undefined

        try {
            const failing = (await store.listConnections(scope)).filter(({ status }) => status === 'error')

            notes.push(
                ...failing.slice(0, NOTED).map(({ name }) => t.failingConnection(short(name))),
                ...(failing.length > NOTED ? [t.moreFailing(failing.length - NOTED)] : [])
            )
        } catch (error) {
            log.error({ connectionId: connection.id, ...errorFields(error) }, 'could not list connections')
            notes.push(t.connectionsUnread)
            unlisted = true
        }
    }

    const blocks = shown.map(({ block }) => block)
    const { text, cut } = fitted(blocks.length > 0 ? [t.readyHeading, ...blocks] : [], notes, t.cut)
    const whole = !cut && rest.length === 0 && !uncertain && !unlisted

    // The one project of the answer, where the answer is all about it.
    return { text, only: whole && shown.length === 1 ? shown[0]?.project : undefined }
}

/** Answers messages of one process: it counts how often each person asks. */
export function readiness(
    options: ReadinessOptions,
    spaces = spaceLocales(options.store, options.clock, options.localeTimeoutMs)
) {
    const { store, auth, clock, log } = options
    const asked = rateLimit({ max: ASKED_PER_MINUTE, windowMs: 60_000, clock })

    return async (
        connection: InboundConnection,
        event: Message,
        signal: AbortSignal
    ): Promise<InteractionReply> => {
        const { actor, channel } = event.context
        const ms = options.readinessTimeoutMs ?? TIMEOUT_MS
        // That of the space, whoever asks: in a direct message there is no channel to take it from.
        const space = event.direct ? undefined : channel
        const linked = { baseUrl: options.baseUrl, orgId: connection.orgId }
        const projects = grantPage(linked, '/projects')
        // English until the space has been read: an answer given before that knows of no channel.
        let locale: Locale = 'en'
        const t = () => strings(locale).chat.message
        // In a direct message there is only the person, and no space to tell the projects by.
        const say = (text: string, link = { label: t().openGrant, url: projects }): InteractionReply => ({
            kind: event.direct ? 'message' : 'ephemeral',
            text,
            ...(locale !== 'en' && { locale }),
            link
        })

        const email =
            !actor.identityUnavailable && actor.identityProven && actor.emailAuthoritative
                ? actor.email
                : undefined

        if (email && !asked.take(`${connection.id}|${actor.externalId}`)) {
            // Past the limit nothing is read, for the language either.
            locale = spaces.kept(connection, space)
            return say(t().askAgain)
        }

        // Read first, so that whatever is said after it, a failure too, is said in it.
        locale = await spaces.of(connection, space, signal)

        // The proof could not be looked at: asking again may do, where signing in would not be the answer.
        if (actor.identityUnavailable) return say(t().couldNotCheck)
        if (!email) {
            const { identity } = strings(locale).chat
            const hint = actor.identityHintKind ? identity[actor.identityHintKind] : actor.identityHint

            return say(hint ? `${t().unknownPerson} ${hint}` : t().unknownPerson)
        }

        try {
            const answer = await within(ms, signal, async (late) => {
                const userId = await store.memberByVerifiedEmail({ orgId: connection.orgId }, email)

                if (late()) return undefined

                // The web's own answer to who is a member, and so to who reads releases.
                const member = userId && (await memberAccess(auth, userId, connection.orgId))

                if (late()) return undefined
                if (!member) return say(t().notMember)

                const found = await report(
                    options,
                    connection,
                    event.direct ? undefined : (channel ?? ''),
                    member.permissions.has('org.connections.manage'),
                    late,
                    t()
                )

                if (!found) return undefined

                const { text, only } = found

                return say(
                    text,
                    only
                        ? {
                              label: t().openReleases,
                              // By id: a slug would name another project to who is in another organization.
                              url: grantPage(linked, `/projects/${encodeURIComponent(only.id)}/releases`)
                          }
                        : undefined
                )
            })

            if (answer) return answer
            log.error({ connectionId: connection.id }, 'could not answer a message in time')

            return say(t().couldNotCheck)
        } catch (error) {
            log.error({ connectionId: connection.id, ...errorFields(error) }, 'could not answer a message')

            return say(t().couldNotCheck)
        }
    }
}
