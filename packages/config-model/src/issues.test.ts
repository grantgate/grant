// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { configIssue, headerNameHider, type Segment } from './issues.ts'

const HEADERS = ['actions', 0, 'executor', 'config', 'headers']
/** A token where a header's name belongs: what is said about that header must not pass it on. */
const PASTED = 'sk-acme-0123456789'
const documentWith = (headers: object) => ({ actions: [{ id: 'hook', executor: { config: { headers } } }] })

describe('headerNameHider', () => {
    const document = documentWith({ Accept: 'text/plain', [PASTED]: 'x' })
    const about = (pointer: Segment[], under: unknown = document) =>
        configIssue(under, 'CFG-502', pointer, 'Not a header value', { max: 1 })

    it('tells a header by its place and the length of its name, and points at headers', () => {
        expect(headerNameHider(document)(about([...HEADERS, PASTED, 'value']))).toEqual({
            code: 'CFG-502',
            severity: 'error',
            path: 'actions[hook].executor.config.headers',
            pointer: HEADERS,
            message: 'Header 2 of headers (a name of 18 characters): Not a header value',
            params: { max: 1 },
            // What was said already has no id of its own here: it is quoted after the lead.
            words: {
                message: [
                    { id: 'config.header_at', params: { at: 2, length: 18 } },
                    { english: 'Not a header value' }
                ]
            }
        })
    })

    it('does the same in the document an envelope holds', () => {
        const envelope = { document }
        const issue = about(['document', ...HEADERS, PASTED], envelope)

        expect(headerNameHider(envelope)(issue)).toMatchObject({
            path: 'document.actions[hook].executor.config.headers',
            pointer: ['document', ...HEADERS],
            message: 'Header 2 of headers (a name of 18 characters): Not a header value'
        })
    })

    it('leaves every other issue as it is', () => {
        const hide = headerNameHider(document)

        for (const pointer of [
            [],
            HEADERS,
            [...HEADERS, 0],
            ['actions', 0, 'executor', 'config', 'body', PASTED],
            ['actions', 0, 'mapping', 'headers'],
            ['variables', 0, 'value']
        ]) {
            const issue = about(pointer)

            expect(hide(issue)).toBe(issue)
        }
    })

    // Counted, not timed: listing them for each issue would read 20,000 names 20,000 times.
    it('lists an action’s headers once, however many issues are about them', () => {
        const names = Array.from({ length: 1000 }, (_, i) => `X-Acme-${i}`)
        let listed = 0
        const headers = new Proxy(Object.fromEntries(names.map((name) => [name, 'x'])), {
            ownKeys: (target) => {
                listed += 1
                return Reflect.ownKeys(target)
            }
        })
        const counted = documentWith(headers)
        const issues = names.map((name) => about([...HEADERS, name], counted))
        const hidden = issues.map(headerNameHider(counted))

        expect(listed).toBe(1)
        expect(hidden.at(-1)?.message).toBe(
            'Header 1000 of headers (a name of 10 characters): Not a header value'
        )
    })
})
