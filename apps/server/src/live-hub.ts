// SPDX-License-Identifier: Apache-2.0
// Who hears of what changed (09 §10, 13 §5.9). Each open stream is of one person in one organization. A hint
// is read once to learn whose it is, and goes to the streams of that organization, a draft's only to who may
// configure its project. What a person may see is asked as their stream opens and again while it is open, and
// nothing reaches them while it is being asked. Each person is handed what is theirs apart from the others.

import { type Auth, permissionsOfOrgRole, permissionsOfProjectRoles } from '@grantgate/auth'
import type { ReleaseStatus, RunStatus } from '@grantgate/config-model'
import type { Change, ChangeFeed, Clock } from '@grantgate/core'
import type { GuardedCallbackResultStore, ProjectRoleStore, Store } from '@grantgate/db'

/** What a stream is sent: ids and a status, and nothing that says what they are. */
export type LiveEvent =
    | { kind: 'run'; runId: string; projectId: string; releaseId: string; status: RunStatus }
    | { kind: 'release'; releaseId: string; projectId: string; status: ReleaseStatus }
    | { kind: 'config' | 'draft'; projectId: string }
    | { kind: 'reset' }

/** Why a stream ended, where it was not the browser that left. */
export type Ended = 'session' | 'membership' | 'organization' | 'deaf' | 'stopping' | 'failed'

export interface Watcher {
    userId: string
    orgId: string
    orgRole: string
    /** The session's chosen organization when the stream opened: a change of it ends the stream. */
    activeOrganizationId: string | null
    /** The headers it came with, to ask again whether the session stands. */
    headers: Headers
}

export interface LiveStream {
    /** What waits, merged by what it is of; nothing after `idleMs` with nothing to say; null once it ended. */
    next(idleMs: number): Promise<LiveEvent[] | null>
    /** The browser went, or could not be written to. */
    close(): void
    /** Aborted once the stream has ended, for whoever is not waiting in `next`. */
    readonly closed: AbortSignal
    readonly ended: Ended | 'left' | undefined
}

export interface LiveHub {
    open(who: Watcher): LiveStream | 'per_person' | 'per_process' | 'deaf'
    /** Ends every stream and opens no more. */
    close(): void
}

export interface LiveHubOptions {
    feed: ChangeFeed
    store: Pick<Store, 'getReleaseSummary' | 'getRevision' | 'getProject'> &
        Pick<GuardedCallbackResultStore, 'getRunDetail'> &
        Pick<ProjectRoleStore, 'listProjectRoles'>
    auth: Pick<Auth, 'peekSession' | 'memberRole'>
    clock: Clock
    log: { error(fields: object, message: string): void }
    /** Streams one process holds at most (GRANT_SSE_MAX_CONNECTIONS). */
    maxStreams: number
}

export const STREAMS_PER_PERSON = 10
/** How often what a person may see is asked again. */
export const RECHECK_MS = 30_000
/** What waits for one slow reader at most; past it, only to read again. */
const WAITING_PER_STREAM = 200
/** Hints waiting to be read at most; past it, everyone is told to read again. */
const WAITING_HINTS = 1000
/** How long a look at the store or at sign-in may take, from its start, before what it was for is given up. */
export const LOOK_LIMIT_MS = 10_000
/**
 * How many checks and role reads are under way at once, over all people. What changed is read one at a time
 * besides: the hub takes this many and one of the pool at most, and the rest is for people's requests.
 */
export const LOOKS_AT_ONCE = 4

const RESET: LiveEvent = { kind: 'reset' }

type Hint = Exclude<Change, { kind: 'access' | 'reset' }>

/** Whose a hint is, and what to say of it. */
interface Found {
    orgId: string
    event: LiveEvent
}

/** `look`, or a failure once it has taken too long: a query that never answers must hold nothing up. */
function within<T>(look: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('It took too long')), LOOK_LIMIT_MS)
    })

    return Promise.race([look, late]).finally(() => clearTimeout(timer))
}

/**
 * Runs what it is given a few at a time, in the order asked, but what is given as `first` ahead of the rest.
 * Each has its limit from its own start, so that waiting in line is never taken for a hang; one that hangs
 * gives its place up with that.
 */
function inTurn(places: number) {
    const ahead: (() => void)[] = []
    const line: (() => void)[] = []
    let free = places

    return async <T>(look: () => Promise<T>, first = false) => {
        if (free > 0) free--
        else await new Promise<void>((turn) => (first ? ahead : line).push(turn))
        try {
            return await within(look())
        } finally {
            const next = ahead.shift() ?? line.shift()
            if (next) next()
            else free++
        }
    }
}

const keyOf = (hint: Hint) =>
    `${hint.kind} ${hint.kind === 'run' ? hint.runId : hint.kind === 'release' ? hint.releaseId : hint.revisionId}`

/** A stream as the hub holds it. */
interface Open extends LiveStream {
    readonly who: Watcher
    orgRole: string
    push(key: string, event: LiveEvent): void
    end(why: Ended | 'left'): void
}

function streamOf(who: Watcher, left: (stream: Open) => void): Open {
    const waiting = new Map<string, LiveEvent>()
    let ended: Ended | 'left' | undefined
    let wake = () => {}
    const closed = new AbortController()

    const stream: Open = {
        who,
        orgRole: who.orgRole,
        closed: closed.signal,
        get ended() {
            return ended
        },
        push(key, event) {
            // What comes after a word to read again is covered by the reading that answers it.
            if (ended || waiting.has('reset')) return
            if (event.kind === 'reset' || waiting.size >= WAITING_PER_STREAM) {
                waiting.clear()
                waiting.set('reset', RESET)
            } else {
                waiting.set(key, event)
            }
            wake()
        },
        end(why) {
            if (ended) return
            ended = why
            waiting.clear()
            left(stream)
            wake()
            closed.abort()
        },
        close() {
            stream.end('left')
        },
        async next(idleMs) {
            if (!ended && waiting.size === 0) {
                let timer: NodeJS.Timeout | undefined
                await new Promise<void>((resolve) => {
                    wake = resolve
                    timer = setTimeout(resolve, idleMs)
                })
                clearTimeout(timer)
                wake = () => {}
            }
            if (ended) return null
            const events = [...waiting.values()]
            waiting.clear()

            return events
        }
    }

    return stream
}

/** The streams of one person, asked about together. */
interface Person {
    userId: string
    streams: Set<Open>
    timer?: NodeJS.Timeout
    /** The check under way: nothing is delivered to the person before it is done. */
    checking?: Promise<void>
    /** Something changed since the check under way began. */
    again: boolean
    /** How many times a check has been asked for: what was read before the latest is not current. */
    round: number
    /** What waits to be handed to their streams, by what it is of. */
    waiting: Map<string, Found>
    handing: boolean
}

export function createLiveHub(options: LiveHubOptions): LiveHub {
    const { feed, store, auth, clock, log, maxStreams } = options
    const people = new Map<string, Person>()
    const look = inTurn(LOOKS_AT_ONCE)
    /** By organization and project: its role bindings by user, read once for all a draft may go to. */
    const bindings = new Map<string, ReturnType<typeof readBindings>>()
    const hints = new Map<string, Hint>()
    let count = 0
    let draining = false
    let closed = false

    const everyStream = () => [...people.values()].flatMap((person) => [...person.streams])
    const toReadAgain = (streams: Iterable<Open>) => {
        for (const stream of streams) stream.push('reset', RESET)
    }
    const readAgain = () => toReadAgain(everyStream())
    const endAll = (why: Ended) => {
        for (const stream of everyStream()) stream.end(why)
        hints.clear()
    }

    function left(person: Person, stream: Open) {
        if (!person.streams.delete(stream)) return
        count--
        if (person.streams.size > 0) return
        clearTimeout(person.timer)
        person.waiting.clear()
        people.delete(person.userId)
    }

    async function askAbout(person: Person) {
        // Several tabs share a session and an organization: each is asked about once.
        const sessions = new Map<string, Awaited<ReturnType<Auth['peekSession']>>>()
        const roles = new Map<string, string | null>()

        for (const stream of [...person.streams]) {
            const { headers, orgId, activeOrganizationId } = stream.who
            const cookie = headers.get('cookie') ?? ''
            if (!sessions.has(cookie)) sessions.set(cookie, await auth.peekSession(headers))
            const session = sessions.get(cookie)

            if (session?.userId !== person.userId) stream.end('session')
            else if (session.activeOrganizationId !== activeOrganizationId) stream.end('organization')
            else {
                if (!roles.has(orgId)) roles.set(orgId, await auth.memberRole(person.userId, orgId))
                const role = roles.get(orgId)

                if (role) stream.orgRole = role
                else stream.end('membership')
            }
        }
    }

    async function rounds(person: Person) {
        do {
            await look(() => {
                // What was heard while this waited for its turn is answered by it.
                person.again = false

                return askAbout(person)
            })
        } while (person.again && person.streams.size > 0)
    }

    function check(person: Person) {
        // What was asked before this is not current, whether or not the turn of this check has come.
        person.round++
        if (person.checking) {
            person.again = true
            return
        }
        clearTimeout(person.timer)
        person.checking = rounds(person)
            .catch((error: unknown) => {
                log.error({ err: error }, 'could not check what a stream may see; it is closed')
                for (const stream of [...person.streams]) stream.end('failed')
            })
            .finally(() => {
                person.checking = undefined
                if (person.streams.size === 0) return
                // Heard after the last round had already looked.
                if (person.again) check(person)
                else person.timer = setTimeout(() => check(person), RECHECK_MS)
            })
    }

    /** Undefined where what the hint names is gone. */
    async function read(hint: Hint): Promise<Found | undefined> {
        if (hint.kind === 'run') {
            const run = await store.getRunDetail(hint.runId)
            if (!run) return undefined
            const { orgId, projectId, releaseId, status } = run

            return { orgId, event: { kind: 'run', runId: hint.runId, projectId, releaseId, status } }
        }
        if (hint.kind === 'release') {
            const { orgId, releaseId } = hint
            const release = await store.getReleaseSummary({ orgId }, releaseId)

            return (
                release && {
                    orgId,
                    event: {
                        kind: 'release',
                        releaseId,
                        projectId: release.projectId,
                        status: release.status
                    }
                }
            )
        }
        const revision = await store.getRevision(hint.revisionId)
        const project = revision && (await store.getProject(revision.projectId))

        return project && { orgId: project.orgId, event: { kind: hint.kind, projectId: project.id } }
    }

    async function readBindings(orgId: string, projectId: string) {
        // Ahead of the checks that wait: everyone the draft may go to waits for this one read.
        const rows = await look(() => store.listProjectRoles({ orgId }, projectId, clock.now()), true)
        const byUser = new Map<string, typeof rows>()
        for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row])

        return byUser
    }

    /** The project's bindings as last read since a change was heard, or a new read of them. */
    function bindingsOf(orgId: string, projectId: string) {
        const key = `${orgId} ${projectId}`
        let read = bindings.get(key)

        if (!read) {
            read = readBindings(orgId, projectId)
            bindings.set(key, read)
            // One that failed is not kept: whoever asks next has them read anew.
            read.catch(() => {
                if (bindings.get(key) === read) bindings.delete(key)
            })
        }

        return read
    }

    async function mayConfigure(person: Person, stream: Open, projectId: string) {
        if (permissionsOfOrgRole(stream.orgRole).has('project.configure')) return true
        const held = (await bindingsOf(stream.who.orgId, projectId)).get(person.userId) ?? []
        // By the clock as it is now: what has run out since the read grants nothing.
        const now = clock.now()
        const live = held.filter(({ expiresAt }) => expiresAt === null || expiresAt > now)

        return permissionsOfProjectRoles(live.map(({ role }) => role)).has('project.configure')
    }

    async function give(person: Person, stream: Open, key: string, event: LiveEvent) {
        for (;;) {
            // A change to what they may see is judged before anything more reaches them.
            while (person.checking) await person.checking
            if (stream.ended) return
            const { round } = person
            const may = event.kind !== 'draft' || (await mayConfigure(person, stream, event.projectId))

            // A check began while this was asked: what was answered may be from before the change.
            if (round !== person.round) continue
            if (may) stream.push(key, event)
            return
        }
    }

    /** Hands one person what waits for them, in turn; nobody else waits for it. */
    async function hand(person: Person) {
        if (person.handing) return
        person.handing = true
        // What is queued while this runs is added to the map, and handed over in its turn.
        for (const [key, { orgId, event }] of person.waiting) {
            person.waiting.delete(key)
            try {
                for (const stream of [...person.streams]) {
                    if (stream.who.orgId === orgId) await give(person, stream, key, event)
                }
            } catch (error) {
                log.error({ err: error }, 'could not judge what a stream may hear; it is told to read again')
                toReadAgain(person.streams)
            }
        }
        person.handing = false
    }

    function queue(person: Person, key: string, found: Found) {
        if (person.waiting.size >= WAITING_PER_STREAM) {
            person.waiting.clear()
            toReadAgain(person.streams)
            return
        }
        person.waiting.set(key, found)
        void hand(person)
    }

    async function drain() {
        if (draining) return
        draining = true
        // A hint told while this runs is added to the map, and read in its turn.
        for (const [key, hint] of hints) {
            hints.delete(key)
            try {
                const found = await within(read(hint))
                if (!found) continue
                for (const person of people.values()) {
                    const there = [...person.streams].some((stream) => stream.who.orgId === found.orgId)
                    if (there) queue(person, key, found)
                }
            } catch (error) {
                log.error({ err: error }, 'could not read what changed; streams are told to read again')
                readAgain()
            }
        }
        draining = false
    }

    function heard(change: Change) {
        // What was read before a draft, or before a change to anyone's access, judges nothing after it.
        if (change.kind === 'draft' || change.kind === 'access' || change.kind === 'reset') bindings.clear()
        if (change.kind === 'access') {
            const person = people.get(change.userId)
            if (person) check(person)
            return
        }
        if (change.kind === 'reset') {
            readAgain()
            for (const person of people.values()) check(person)
            return
        }
        if (count === 0) return
        const orgOf = change.kind === 'release' ? change.orgId : undefined
        if (orgOf && !everyStream().some((stream) => stream.who.orgId === orgOf)) return
        if (hints.size >= WAITING_HINTS) {
            hints.clear()
            readAgain()
            return
        }
        hints.set(keyOf(change), change)
        void drain()
    }

    const stop = feed.listen(heard, (hearing) => {
        if (!hearing) endAll('deaf')
    })

    return {
        open(who) {
            if (closed || !feed.hearing()) return 'deaf'
            const person = people.get(who.userId) ?? {
                userId: who.userId,
                streams: new Set<Open>(),
                again: false,
                round: 0,
                waiting: new Map<string, Found>(),
                handing: false
            }
            if (person.streams.size >= STREAMS_PER_PERSON) return 'per_person'
            if (count >= maxStreams) return 'per_process'

            const stream = streamOf(who, (gone) => left(person, gone))
            person.streams.add(stream)
            count++
            people.set(who.userId, person)
            // Whoever let them in asked before this stream was here to be told of a change: asked again, and
            // nothing reaches the person until that is answered.
            check(person)

            return stream
        },
        close() {
            closed = true
            stop()
            endAll('stopping')
        }
    }
}
