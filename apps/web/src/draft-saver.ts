// SPDX-License-Identifier: Apache-2.0
// Saving the builder's draft by itself (04 §3.3): after typing stops, or at once for a choice, one save at a
// time. It holds two documents: the server's as last read or saved, and the one the person sees. An edit
// changes only the second, and a save sends it. Where the server has something newer, ours is merged onto it.

import { ApiError, type Draft } from './api.ts'
import {
    arrange,
    isItemList,
    isObject,
    keyed,
    keyOf,
    keysIn,
    type Path,
    same,
    sameName,
    samePath,
    valueAt,
    withValue
} from './draft-document.ts'
import {
    type Conflict,
    carries,
    type Doubt,
    type Gone,
    type Merged,
    merge3,
    overtaken
} from './draft-merge.ts'

/** What the server holds: the open draft, or with none, what a first change opens one from. */
export type Stored =
    | { draft: Draft; etag: string }
    | { draft: null; document: unknown; revisionId: string | null }

export const documentOf = (stored: Stored) => (stored.draft ? stored.draft.document : stored.document)

export interface DraftPorts {
    /** Writes over the version `etag` names, or, with none, opens a draft on `baseRevisionId`. */
    save(
        document: unknown,
        from: { etag: string } | { baseRevisionId: string | null }
    ): Promise<{ draft: Draft; etag: string }>
    open(): Promise<{ draft: Draft; etag: string } | null>
    /** What a first change would be made to: what is published, or the starter. */
    published(): Promise<Stored>
    /** What became of a draft that is not open any more. */
    fate(draftId: string): Promise<'published' | 'discarded'>
    /** A version the server holds now, for the rest of the app to show. */
    holds(stored: Stored): void
    now(): number
}

/** Why nothing can be saved until something else happens. */
export type Held = 'pending_approval' | 'forbidden' | 'discarded'

export interface DraftState {
    stored: Stored
    /** As the person sees it. */
    document: unknown
    status: 'saved' | 'waiting' | 'saving' | 'failed' | 'held'
    held: Held | null
    /** Dropping or reopening: no edit is taken meanwhile. */
    busy: boolean
    error: unknown
    /** A failed save is to be tried again by itself. */
    retrying: boolean
    conflicts: Conflict[]
    savedAt: number | null
    unsaved: boolean
}

export const TYPING_MS = 800
const RETRY_MS = [2000, 5000, 15_000, 30_000]

/** Answers that say the server's document is not the one written over. */
const MOVED = [
    'config.draft_conflict',
    'config.draft_discarded',
    'config.draft_published',
    'config.pending_approval',
    'config.rebase_required'
]

/** Whether a value says in JSON what it holds: no NaN, and no entry of a list left out. */
function writable(value: unknown): boolean {
    if (typeof value === 'number') return Number.isFinite(value)
    // Array.from makes a hole undefined, which is refused.
    if (Array.isArray(value)) return Array.from(value).every(writable)
    if (isObject(value)) return Object.values(value).every((each) => each === undefined || writable(each))

    return value === null || typeof value === 'string' || typeof value === 'boolean'
}

/** Which version of which document: the same again is a server that has not moved. */
const versionOf = (stored: Stored) =>
    stored.draft ? `${stored.draft.id}.${stored.draft.draftVersion}` : `${stored.revisionId}`

/** Whether `next` is the version one write makes of `over`. */
const follows = (over: Stored, next: Stored) =>
    next.draft !== null &&
    (!over.draft || next.draft.id === over.draft.id) &&
    next.draft.draftVersion === (over.draft?.draftVersion ?? 0) + 1

/** An item someone else removed, as it was then, beside what has been typed into it since. */
type Removed = Gone & { was: unknown }

const keyAt = (path: Path) => (path.at(-1) as { key: string }).key
const fields = (item: unknown) => (isObject(item) ? item : {})

/** A conflict takes the place of an earlier one about the same thing. */
const noted = (earlier: readonly Conflict[], found: readonly Conflict[]) => [
    ...earlier.filter((old) => !found.some((each) => samePath(each.path, old.path))),
    ...found
]

/**
 * A removed item that arrives from the server again, under its name, is an item of its own: the offer to put
 * the old one back goes, as that would make a second, and what had been typed into it is offered on the new.
 */
function returned(
    conflicts: Conflict[],
    gone: Map<string, Removed>,
    before: unknown,
    { base, mine }: Merged
) {
    let out = conflicts

    for (const [key, { path, was }] of gone) {
        const list = path.slice(0, -1)
        const inList = (document: unknown) => {
            const found = valueAt(document, list)
            return isItemList(found) ? found : []
        }
        const called = (each: object) => sameName(each, was as object)
        const arrived = inList(before).some(called) ? undefined : inList(base).find(called)
        const back = arrived && inList(mine).find((each) => keyOf(each) === keyOf(arrived))
        if (!back) continue

        gone.delete(key)
        const offer = out.find((each) => each.kind === 'gone' && samePath(each.path, path))
        if (!offer) continue

        out = out.filter((each) => each !== offer)
        const { value } = offer.other as { value: unknown }
        const [old, typed] = [fields(was), fields(value)]
        const changed = [...new Set([...Object.keys(old), ...Object.keys(typed)])].filter(
            (name) => !same(typed[name], old[name]) && !same(typed[name], back[name])
        )
        out = noted(
            out,
            changed.map((name) => ({
                kind: 'changed',
                path: [...list, { key: keyOf(back) as string }, name],
                name: `${offer.name}.${name}`,
                other: { value: typed[name] },
                typed: true
            }))
        )
    }

    return out
}

export class DraftSaver {
    #ports: DraftPorts
    #stored: Stored
    /** The server's document as last read or saved, and the one the person sees. */
    #base: unknown
    #mine: unknown
    /** A save that got no answer, and what it was written over: it is on the server, or may still arrive. */
    #lost: { sent: unknown; over: Stored } | undefined
    /** The server's document has moved, or may have: it is read before the next save. */
    #behind = false
    #held: Held | null = null
    /** The server said no to the document as it is: it is not sent again until it changes. */
    #refused = false
    #error: unknown = null
    #failures = 0
    #moves = 0
    #sending = false
    /** The last drop or reopen asked for, while it is under way. */
    #busy: { kind: string; done: Promise<void> } | null = null
    #running: Promise<void> | null = null
    /** Typing has not stopped yet. */
    #typing: ReturnType<typeof setTimeout> | undefined
    /** Before the next try: the back-off, or what the server asked, whichever is longer. */
    #wait: ReturnType<typeof setTimeout> | undefined
    /** When the wait the server asked for ends. */
    #until = 0
    /** Moves on at every write and every document taken: a read that started before is not taken. */
    #seq = 0
    #conflicts: Conflict[] = []
    /** Items others removed, for an edit still on its way to one. What we remove is never here. */
    #gone = new Map<string, Removed>()
    /** Keys of the items we removed: what is still on its way to one goes with it. */
    #removed = new Set<string>()
    #savedAt: number | null = null
    #disposed = false
    #listeners = new Set<() => void>()
    #count = 0
    #fresh = () => `k${++this.#count}`
    state: DraftState

    constructor(stored: Stored, ports: DraftPorts) {
        this.#stored = stored
        this.#ports = ports
        this.#base = this.#mine = keyed(documentOf(stored), this.#fresh)
        if (stored.draft?.status === 'pending_approval') this.#held = 'pending_approval'
        this.state = this.#read()
    }

    subscribe = (listener: () => void) => {
        this.#listeners.add(listener)
        return () => {
            this.#listeners.delete(listener)
        }
    }

    /**
     * One value changed, or removed: a choice is saved at once, typing once it stops. A value that cannot be
     * written, or is for an item that is not there, is not taken, and why is returned, to show where it was
     * typed.
     */
    edit(
        path: Path,
        value: unknown,
        kind: 'typing' | 'choice' = 'typing',
        after?: readonly string[]
    ): string | undefined {
        if (this.#disposed) return
        if (this.#busy) return 'The draft is being read again. Type this once that is done.'
        if (value !== undefined && !writable(value)) {
            return 'This cannot be saved. Check that each number is finite and each entry of a list is filled in.'
        }

        // An item that is not there is only put back where it is said to go; a new one is added to its list.
        const absent = path.findIndex(
            (step, i) =>
                typeof step !== 'string' &&
                (i < path.length - 1 || (value !== undefined && after === undefined)) &&
                valueAt(this.#mine, path.slice(0, i + 1)) === undefined
        )
        if (absent >= 0) return this.#tooLate(path, absent + 1, value, after)

        const had = keysIn(this.#mine)
        this.#mine = keyed(withValue(this.#mine, path, value, after), this.#fresh, this.#mine)
        const has = keysIn(this.#mine)
        for (const key of had) if (!has.has(key)) this.#removed.add(key)
        // Put back: from here on, its removal is ours.
        for (const key of has) this.#gone.delete(key)

        this.#refused = false
        if (this.#wait === undefined && this.#held !== 'forbidden') this.#error = null
        this.#agree(this.#base)
        // Typed back to what the server has: there is nothing to try again.
        if (!this.#unsaved()) this.#settle()
        clearTimeout(this.#typing)
        this.#typing = undefined

        if (kind === 'choice') {
            void this.#pump()
        } else {
            this.#typing = setTimeout(() => {
                this.#typing = undefined
                void this.#pump()
            }, TYPING_MS)
        }
        this.#tell()
    }

    /** Saves what waits now; resolves once it is saved, or cannot be for the time being: whether all is. */
    flush = async () => {
        clearTimeout(this.#typing)
        this.#typing = undefined

        do await this.#pump()
        while (this.#may())

        return !this.#unsaved()
    }

    /** Tries now. A wait the server asked for is still waited out. */
    retry = () => {
        if (this.#held === 'forbidden') this.#held = null
        this.#refused = false
        this.#cut()
        this.#tell()
        return this.flush()
    }

    /** The other way with a conflict: theirs where ours was kept, or what of ours was left out. */
    take(conflict: Conflict) {
        if (this.#busy) return
        this.dismiss(conflict)
        const { other, path } = conflict
        if (!other) return

        if ('order' in other) {
            const list = valueAt(this.#mine, path)
            if (!Array.isArray(list)) return
            const now = list.map((item) => keyOf(item) as string)
            const order = arrange(other.order, now, (key) => now.includes(key))
            this.edit(
                path,
                order.map((key) => list[now.indexOf(key)]),
                'choice'
            )
        } else {
            this.edit(path, other.value, 'choice', other.after)
        }
    }

    dismiss(conflict: Conflict) {
        this.#conflicts = this.#conflicts.filter((each) => each !== conflict)
        this.#tell()
    }

    /**
     * Throws away what the server does not have, once what it has is here. Where that cannot be read it
     * rejects, with everything kept.
     */
    drop = () =>
        this.#alone('drop', async () => {
            const next = await this.#latest()
            if (this.#disposed) return

            // With the keys of what is still there, so that what points at an item goes on pointing at it.
            this.#base = this.#mine = merge3(this.#base, this.#mine, documentOf(next), this.#fresh).base
            this.#stored = next
            this.#lost = undefined
            this.#behind = this.#refused = false
            this.#moves = 0
            this.#conflicts = []
            this.#gone.clear()
            this.#held = null
            if (next.draft?.status === 'pending_approval') this.#hold('pending_approval')
            this.#settle()
            this.#seq += 1
            this.#ports.holds(next)
        })

    /** The draft was discarded and our changes are still wanted: all that is seen goes onto what there is now. */
    reopen = () =>
        this.#alone('reopen', async () => {
            const published = await this.#ports.published()
            const next = (await this.#ports.open()) ?? published
            if (this.#disposed) return

            // Made over what is live: what differs from that is what is kept.
            this.#base = merge3(this.#base, this.#mine, documentOf(published), this.#fresh).base
            this.#lost = undefined
            this.#conflicts = []
            this.#gone.clear()
            this.#held = null
            this.#apply(next)
            this.#settle()
        })

    /**
     * A version read in the background. A newer one of the draft held is taken. Anything else may have been
     * read before what is held, so it is read again here.
     */
    adopt(stored: Stored) {
        if (this.#disposed || this.#busy || this.#sending || this.#held === 'discarded') return

        const mine = this.#stored

        if (mine.draft && stored.draft?.id === mine.draft.id) {
            const newer = stored.draft.draftVersion - mine.draft.draftVersion

            if (newer > 0) {
                this.#take(stored, this.#seq)
                this.#tell()
                void this.#pump()
                return
            }
            if (newer < 0 || stored.draft.status === mine.draft.status) return
        } else if (!mine.draft && !stored.draft && mine.revisionId === stored.revisionId) {
            return
        }

        void this.#look()
    }

    /**
     * Nothing is written, retried or told after this. It saves nothing itself: whoever disposes has flushed
     * first, as the draft room does before a move away, and asks before a tab closes with anything unsaved.
     */
    dispose() {
        this.#disposed = true
        clearTimeout(this.#typing)
        clearTimeout(this.#wait)
    }

    #unsaved() {
        return this.#lost !== undefined || !same(this.#mine, this.#base)
    }

    /** The server holds `base`. Where ours says the same, it is ours to the keys of its items. */
    #agree(base: unknown) {
        this.#base = same(this.#mine, base) ? this.#mine : base
    }

    /** Whether a save may be sent now. */
    #may() {
        const stopped = this.#disposed || this.#busy || this.#held || this.#refused
        return !stopped && this.#wait === undefined && this.#typing === undefined && this.#unsaved()
    }

    #pump(): Promise<void> {
        this.#running ??= this.#run().finally(() => {
            this.#running = null
            // Asked for as the run was ending.
            if (this.#may()) void this.#pump()
        })
        return this.#running
    }

    async #run() {
        // Not inside the edit or the listener that asked.
        await undefined
        while (this.#may()) await this.#attempt()
        this.#tell()
    }

    async #attempt() {
        let sent: unknown

        try {
            if (this.#behind) {
                await this.#catchUp()
                if (!this.#may()) {
                    if (!this.#unsaved()) this.#done()
                    return
                }
            }

            const stored = this.#stored
            // Until the version moves, what was sent is sent again: whichever of the two arrives, it is that.
            sent = this.#lost?.sent ?? this.#mine
            this.#sending = true
            this.#seq += 1
            this.#tell()

            const saved = await this.#ports
                .save(sent, stored.draft ? { etag: stored.etag } : { baseRevisionId: stored.revisionId })
                .finally(() => {
                    this.#sending = false
                    this.#seq += 1
                })
            if (this.#disposed) return

            this.#stored = saved
            this.#lost = undefined
            this.#agree(sent)
            this.#moves = 0
            this.#done()
            this.#ports.holds(saved)
        } catch (error) {
            if (!this.#disposed) this.#failed(error, sent)
        }
        this.#tell()
    }

    /** The server holds what was to be saved. */
    #done() {
        this.#savedAt = this.#ports.now()
        this.#error = null
        this.#failures = 0
    }

    /** What failed is not what is held now: its back-off and reason go. A wait the server asked for stays. */
    #settle() {
        this.#failures = 0
        this.#cut()
        if (this.#wait === undefined && this.#held !== 'forbidden') this.#error = null
    }

    /** No back-off is waited out any longer, only what is left of a wait the server asked for. */
    #cut() {
        clearTimeout(this.#wait)
        const left = this.#until - this.#ports.now()
        this.#wait = undefined
        if (left > 0) this.#sleep(left)
    }

    #sleep(ms: number) {
        this.#wait = setTimeout(() => {
            this.#wait = undefined
            void this.#pump()
        }, ms)
    }

    /** Something else stands in the way now, and an earlier failure is not the reason. */
    #hold(held: Held, error: unknown = null) {
        this.#held = held
        this.#error = error
    }

    #failed(error: unknown, sent: unknown) {
        const code = error instanceof ApiError ? error.code : undefined
        const status = error instanceof ApiError ? error.status : 0

        if (sent !== undefined && code !== undefined && MOVED.includes(code)) {
            this.#behind = true
            this.#error = null
            // Time after time: someone is writing, so wait a little.
            if (++this.#moves > 3) this.#later(error)
            return
        }
        if (status === 403) return this.#hold('forbidden', error)

        // No answer, or a server's failure: a write that was sent may have been made, or still be.
        const unsure = status === 0 || status >= 500 || code === 'etag.missing'
        if (sent !== undefined && unsure) {
            this.#lost ??= { sent, over: this.#stored }
            this.#behind = true
        }
        if (sent === undefined || unsure || [401, 408, 429].includes(status)) {
            this.#later(error)
        } else {
            // The server said no to that document, so it is on its way nowhere. One changed since is another.
            this.#lost = undefined
            this.#refused = same(this.#mine, sent)
            this.#error = this.#refused ? error : null
        }
    }

    /** The one place that says when the next try is. */
    #later(error: unknown) {
        const asked = error instanceof ApiError ? (error.retryAfter ?? 0) * 1000 : 0
        const backOff = RETRY_MS[Math.min(this.#failures, RETRY_MS.length - 1)] as number

        this.#error = error
        this.#failures += 1
        this.#until = asked && this.#ports.now() + asked
        clearTimeout(this.#wait)
        this.#sleep(Math.max(asked, backOff))
    }

    #latest = async (): Promise<Stored> => (await this.#ports.open()) ?? (await this.#ports.published())

    /** A drop or a reopen, each after the one before it. Asked for again while it is the last, it is that one. */
    #alone(kind: 'drop' | 'reopen', step: () => Promise<void>) {
        if (this.#disposed) return Promise.resolve()
        if (this.#busy?.kind === kind) return this.#busy.done

        const before = this.#busy?.done ?? this.#running
        const asked = { kind, done: Promise.resolve() }
        this.#busy = asked
        asked.done = (async () => {
            // The one before says its own failure to whoever asked for it.
            await before?.catch(() => {})
            try {
                await step()
            } finally {
                if (this.#busy === asked) this.#busy = null
                this.#tell()
                void this.#pump()
            }
        })()
        this.#tell()

        return asked.done
    }

    /** Reads what the server holds and puts ours on it. */
    async #catchUp() {
        const since = this.#seq
        const mine = this.#stored.draft
        const found = await this.#ports.open()
        // Ours is gone. Before our changes go anywhere else: was it published, or thrown away?
        const fate = mine && found?.draft.id !== mine.id ? await this.#ports.fate(mine.id) : null
        const next: Stored = found ?? (await this.#ports.published())

        // Asked with all the reading done: an edit may have been typed meanwhile.
        if (fate === 'discarded' && this.#unsaved()) {
            if (since === this.#seq && !this.#disposed) this.#hold('discarded')
            return
        }
        this.#take(next, since)
    }

    async #look() {
        try {
            await this.#catchUp()
        } catch {
            // A look behind the person's back: the next save reads again, and says if it cannot.
            return
        }
        this.#tell()
        void this.#pump()
    }

    /** The one place a read is taken: not after anything written or taken since it started, nor older. */
    #take(next: Stored, since: number) {
        const mine = this.#stored.draft
        const older = mine && next.draft?.id === mine.id && next.draft.draftVersion < mine.draftVersion

        if (!this.#disposed && !this.#sending && !older && since === this.#seq) this.#apply(next)
    }

    /**
     * What a document read is compared with: what the server was last known to hold, or a save of ours that got
     * no answer, once the version has moved and it is taken to have arrived. Judged once: it is then forgotten.
     */
    #judge(next: Stored): { base: unknown; doubt?: Doubt; judged?: boolean } {
        const [was, lost] = [this.#base, this.#lost]
        // Still the version it was sent over: it has not arrived, and may yet.
        if (!lost || versionOf(next) === versionOf(lost.over)) return { base: was }

        const latest = documentOf(next)
        // One write on, it was ours only if it reads as what we sent, as the server keeps just that: the same
        // person may have saved something else in another tab. Further on, what it holds can say.
        const near = follows(lost.over, next)
        const arrived = same(latest, lost.sent) || (!near && carries(latest, lost.sent, was))

        const doubt = near ? undefined : { was, sent: lost.sent }

        return { base: arrived ? lost.sent : was, doubt, judged: true }
    }

    /** All is worked out before any of it is kept, so that a document that cannot be taken changes nothing. */
    #apply(next: Stored) {
        const { base, doubt, judged } = this.#judge(next)
        const merged = merge3(base, this.#mine, documentOf(next), this.#fresh, doubt)
        const gone = new Map(this.#gone)
        for (const each of merged.gone) gone.set(keyAt(each.path), { ...each, was: each.item })
        const standing = this.#conflicts.filter((old) => old.typed || !overtaken(old, base, merged.base))
        const conflicts = returned(noted(standing, merged.conflicts), gone, base, merged)
        const lost = this.#lost !== undefined

        if (judged) this.#lost = undefined
        this.#stored = next
        this.#base = merged.base
        this.#mine = merged.mine
        this.#behind = this.#refused = false
        this.#gone = gone
        this.#conflicts = conflicts
        if (next.draft?.status === 'pending_approval') this.#hold('pending_approval')
        else if (this.#held !== 'forbidden') this.#held = null
        // A read may show that a save whose answer was lost had arrived.
        if (!this.#unsaved()) {
            if (lost) this.#done()
            this.#settle()
        }
        this.#seq += 1
        this.#ports.holds(next)
    }

    /**
     * An edit to an item that is not there: not a word if we removed it; where someone else did, it is kept in
     * the offer to put the item back.
     */
    #tooLate(path: Path, depth: number, value: unknown, after?: readonly string[]) {
        const { key } = path[depth - 1] as { key: string }
        const gone = this.#gone.get(key)
        if (!gone) {
            if (this.#removed.has(key)) return
            return 'This item is not in the draft any more, so this was not taken. Open it again from its list.'
        }

        // Kept, so that what is typed next joins it.
        gone.item = withValue(gone.item, path.slice(depth), value, after)
        const other = { value: gone.item, after: gone.after }
        this.#conflicts = noted(this.#conflicts, [{ kind: 'gone', path: gone.path, name: gone.name, other }])
        this.#tell()

        return 'Someone else removed this item. What you typed is kept: put the item back to keep it.'
    }

    #read(): DraftState {
        const unsaved = this.#unsaved()
        const status = this.#held
            ? 'held'
            : this.#sending
              ? 'saving'
              : !unsaved
                ? 'saved'
                : this.#error
                  ? 'failed'
                  : 'waiting'

        // A reason is given only while there is something it keeps from being saved.
        const error = unsaved || this.#held ? this.#error : null

        return {
            stored: this.#stored,
            document: this.#mine,
            status,
            held: this.#held,
            busy: this.#busy !== null,
            error,
            retrying: this.#wait !== undefined && error !== null,
            conflicts: this.#conflicts,
            savedAt: this.#savedAt,
            unsaved
        }
    }

    #tell() {
        if (this.#disposed) return
        this.state = this.#read()
        for (const listener of this.#listeners) listener()
    }
}
