// SPDX-License-Identifier: Apache-2.0
// Whether this tab hears what changes (live.ts), for what asks more slowly while it does and for the frame.

/**
 * `live`: the server is telling, or did a moment ago and is being reached again. `off`: it is not, and there
 * is nothing to say of it (hidden, connecting). `down`: the first tries to reach it have failed. `offline`:
 * the browser has no network.
 */
export type LiveState = 'off' | 'live' | 'down' | 'offline'

let state: LiveState = 'off'
const watching = new Set<() => void>()

export const liveState = () => state
export const isLive = () => state === 'live'

export function setLiveState(next: LiveState) {
    if (next === state) return
    state = next
    for (const changed of watching) changed()
}

export function watchLive(changed: () => void) {
    watching.add(changed)

    return () => {
        watching.delete(changed)
    }
}
