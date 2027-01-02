// SPDX-License-Identifier: Apache-2.0
// What one area of the dashboard gives the check: its pages, and what the server answers them.

import type { Page } from 'playwright-core'

/** What a scene changes of what the server has. */
export interface State {
    /** Nobody is signed in. */
    signedOut?: boolean
    /** The stream of what changes is refused, as where there are too many. */
    stream?: 'refused'
    setupRequired?: boolean
    /** A person who may only look, and not the owner of the organization. */
    readOnly?: boolean
    /** Nothing in any list, and a project with the least a configuration can be. */
    empty?: boolean
    /** Buttons of a release that are refused, with sentences this page has words for and one it has not. */
    refused?: boolean
    /** A member of a second organization too. */
    second?: boolean
    /** Of the webhook URL a channel posts to: nobody keeps one, or a builder is looking. */
    hook?: 'unkept' | 'builder' | 'unkept_builder'
    /** Of a channel's test card: what is answered, or a channel that has moved since it was published. */
    test?: 'sent' | 'failed' | 'unknown' | 'held' | 'moved'
    /** Channels whose targets are not what they take, as they stand or with the next save refused. */
    targets?: 'stored' | 'refused'
}

/** A problem in place of an answer, as the server refuses one. */
export class Refused {
    readonly status: number
    readonly code: string
    /** What the problem says besides its code. */
    readonly more: Record<string, unknown>

    constructor(status: number, code: string, more: Record<string, unknown> = {}) {
        this.status = status
        this.code = code
        this.more = more
    }
}

export const refused = (status: number, code: string, more?: Record<string, unknown>) =>
    new Refused(status, code, more)

/** The server's own schema of an answer, or why there is none to hold it to. */
export type Schema<T> = { parse(value: unknown): T } | { none: string }

export interface Endpoint {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH'
    /** After `/api/v1/`, or after `/api/` for the sign-in library. */
    path: string
    schema: Schema<unknown>
    answer: (state: State) => unknown
    etag?: string
}

/** An answer that is typed by the server's schema, and parsed with it before any page is opened. */
export const endpoint = <T>(
    method: Endpoint['method'],
    path: string,
    schema: Schema<T>,
    answer: (state: State) => NoInfer<T> | Refused,
    etag?: string
): Endpoint => ({ method, path, schema, answer, ...(etag && { etag }) })

export interface Scene {
    name: string
    path: string
    state?: State
    /** Something on the page that only what the server answered can have put there. */
    ready: string
    /** Done once the page is ready, in any language: by classes and roles, never by words. */
    act?: (page: Page) => Promise<void>
    /** What only the server's answers can have put where `act` led. */
    after?: string
    /** The page is meant to show an error. Any other view that shows one fails. */
    expectsError?: boolean
    /** The one width the state exists at. */
    only?: 'wide' | 'phone'
}

export interface Area {
    /** Configurations the endpoints answer, each of which the server has to be able to hold. */
    documents?: unknown[]
    endpoints: Endpoint[]
    scenes: Scene[]
}

/** Text of the data, where it is shown: a phone keeps the menu, and what it says, out of sight. */
export const has = (text: string) => `text=${text} >> visible=true`
export const press = (selector: string) => (page: Page) => page.locator(selector).first().click()
/** Presses what opens a dialog, and waits for the dialog. */
export const opens = (selector: string) => async (page: Page) => {
    await press(selector)(page)
    await page.locator('dialog[open]').first().waitFor()
}
