// SPDX-License-Identifier: Apache-2.0
// Test support for the draft saver: the draft routes' rules over one draft, and a saver on top of it.

import { vi } from 'vitest'
import { ApiError, type Draft } from './api.ts'
import { keyOf, valueAt } from './draft-document.ts'
import { DraftSaver, type Stored } from './draft-saver.ts'

export type Item = Record<string, unknown>
export type Doc = { actions: Item[]; [name: string]: unknown }

export const published: Doc = {
    title: 'Releases',
    actions: [
        { id: 'ota', label: 'Publish', style: 'default' },
        { id: 'native', label: 'Build', style: 'default' }
    ]
}

/** As the server keeps it, and as it is compared: without the keys. */
export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null))

/** A promise and what ends it, to hold an answer back. */
export function gate() {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
        release = resolve
    })
    return { held, release }
}

/** The draft routes' rules: a version per write, and no write over one not read. */
export function server(start: unknown = published) {
    let open: { draft: Draft; etag: string } | null = null
    let version = 0
    let id = 1
    let live: unknown = start
    /** Each published document by its revision's id, and which is live. */
    const revisions = new Map([['r-0', start]])
    let revision = 'r-0'
    const self = {
        puts: [] as { document: Doc; from: object }[],
        offline: false,
        /** The next write is made, and its answer never arrives. */
        lose: false,
        /** The next write is answered with this, and not made. */
        refuse: null as unknown,
        /** The next write gets no answer, and arrives only when `land` is called, if it still can then. */
        late: false,
        pending: [] as (() => void)[],
        land: () => self.pending.shift()?.(),
        /** Holds the next write before it is made. */
        hold: null as Promise<void> | null,
        /** Holds the answer to the next write, already made. */
        holdAnswer: null as Promise<void> | null,
        /** Holds the next read of the draft, answered as it stood when asked. */
        holdRead: null as Promise<void> | null,
        /** Holds the next read of what is published. */
        holdPublished: null as Promise<void> | null,
        reads: 0,
        clock: null as number | null,
        closed: 'discarded' as 'published' | 'discarded',
        holds: [] as Stored[],
        get document() {
            return (open ? open.draft.document : live) as Doc
        },
        get draft() {
            return open
        },
        write(document: unknown, status: Draft['status'] = 'draft') {
            version += 1
            const baseRevisionId = open?.draft.baseRevisionId ?? revision
            const draft = { id: `d-${id}`, status, draftVersion: version, baseRevisionId }
            open = { draft: { ...draft, document: plain(document) } as Draft, etag: `"d-${id}.${version}"` }
            return open
        },
        /** Someone publishes: what is live, under a revision of its own. */
        publish(document: unknown) {
            live = plain(document)
            revision = `r-${revisions.size}`
            revisions.set(revision, live)
        },
        /** Publishing or discarding takes the draft away. */
        close(publish: boolean) {
            if (publish) self.publish(open?.draft.document)
            self.closed = publish ? 'published' : 'discarded'
            open = null
            id += 1
            version = 0
        },
        ports: {
            async save(document: unknown, from: { etag: string } | { baseRevisionId: string | null }) {
                const [hold, holdAnswer] = [self.hold, self.holdAnswer]
                self.hold = self.holdAnswer = null
                self.puts.push({ document: plain(document) as Doc, from })
                await hold
                const refusal = self.refuse
                self.refuse = null
                if (self.offline) throw new TypeError('Failed to fetch')
                if (refusal) throw refusal
                const arrive = () => {
                    if ('etag' in from) {
                        if (!open) {
                            throw new ApiError(412, `config.draft_${self.closed}`, `It was ${self.closed}.`)
                        }
                        if (open.draft.status === 'pending_approval')
                            throw new ApiError(409, 'config.pending_approval', 'Waiting.')
                        if (from.etag !== open.etag)
                            throw new ApiError(412, 'config.draft_conflict', 'Changed.')
                    } else if (open) throw new ApiError(428, 'config.draft_conflict', 'If-Match required.')
                    return self.write(document)
                }
                if (self.late) {
                    self.late = false
                    self.pending.push(() => {
                        try {
                            arrive()
                        } catch {
                            // Too late to be made: nobody is left to hear it.
                        }
                    })
                    throw new TypeError('The connection was reset')
                }
                const written = arrive()
                await holdAnswer
                if (self.lose) {
                    self.lose = false
                    throw new TypeError('The connection was reset')
                }
                return written
            },
            open: async () => {
                if (self.offline) throw new TypeError('Failed to fetch')
                const [asked, hold] = [open, self.holdRead]
                self.holdRead = null
                self.reads += 1
                await hold
                return asked
            },
            published: async (): Promise<Stored> => {
                if (self.offline) throw new TypeError('Failed to fetch')
                const hold = self.holdPublished
                self.holdPublished = null
                await hold
                return { draft: null, document: plain(live), revisionId: revision }
            },
            madeOn: async (id: string | null) => {
                if (self.offline) throw new TypeError('Failed to fetch')
                return plain(id === null ? start : revisions.get(id))
            },
            fate: async () => self.closed,
            holds: (stored: Stored) => void self.holds.push(stored),
            now: () => self.clock ?? Date.now()
        }
    }
    return self
}

/** A saver on what is published, or on the draft the server has. */
export function start(from = server()) {
    const saver = new DraftSaver(
        from.draft ?? { draft: null, document: plain(from.document), revisionId: 'r-0' },
        from.ports
    )
    return { from, saver }
}

/** The path step of the action called `id` in what the saver shows. */
export function action(saver: DraftSaver, id: string) {
    const found = (saver.state.document as Doc).actions.find((each) => each.id === id)
    if (!found) throw new Error(`No action ${id}`)
    return { key: keyOf(found) as string }
}

export const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
/** The actions the server holds, or those shown. */
export const actions = (document: unknown) => plain(document as Doc).actions
/** The items of a list as shown, keys and all. */
export const list = (saver: DraftSaver, name = 'actions') =>
    (valueAt(saver.state.document, [name]) ?? []) as Doc['actions']
export const ids = (document: unknown) => actions(document).map((each) => each.id)
export const names = (saver: DraftSaver) => saver.state.conflicts.map((each) => `${each.kind} ${each.name}`)
/** Someone else writes the draft, made from what the server holds. */
export const theirs = (from: ReturnType<typeof server>, change: (document: Doc) => object) =>
    void from.write({ ...from.document, ...change(from.document) })
/** The draft as it is now is read in the background. */
export async function read(saver: DraftSaver, from: ReturnType<typeof server>) {
    saver.adopt(from.draft as Stored)
    await pass()
}
export function refusal(status: number, code: string, retryAfter?: number) {
    const error = new ApiError(status, code, `Refused (${code}).`)
    error.retryAfter = retryAfter
    return error
}
/** A saver over a draft already saved once. */
export async function saved() {
    const at = start()
    at.saver.edit(['title'], 'Draft', 'choice')
    await pass()
    return at
}
