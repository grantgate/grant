// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The project configuration page against a scripted server that keeps the API's ETag and approval rules
// (09 D-09.26, 12 §17).

import { act } from 'react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    alert,
    button,
    container,
    draftAt,
    editor,
    type OpenRevision,
    press,
    queries,
    refetchDraft,
    refetchRevisions,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))

vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

/** What the revision history lists, without dates, newest first. */
const listed = () =>
    [...container.querySelectorAll('[aria-label="Revision history"] > ul > li')].map(
        (item) => item.textContent?.split(' · ')[0] ?? ''
    )

/** The buttons in ink: what there is to press next. */
const inked = () => [...container.querySelectorAll('.btn--main')].map((each) => each.textContent)

describe('a project configuration', () => {
    it('starts a first draft on nothing published, from a document that announces releases', async () => {
        await render('/projects/web')

        expect(container.textContent).toContain('Nothing is published yet')
        await press('Start a draft')

        expect(sent('PUT', '/config/draft')[0]?.body).toEqual({
            baseRevisionId: null,
            document: {
                schemaVersion: 1,
                project: { slug: 'web', name: 'Web' },
                environments: [{ id: 'production', name: 'Production', color: 'orange' }],
                releaseTypes: [
                    {
                        id: 'release',
                        name: 'Release',
                        detection: { sources: [{ kind: 'api' }] },
                        matching: { tagPattern: { value: 'v*' } }
                    }
                ]
            }
        })
        expect(JSON.parse(editor().value)).toMatchObject({ project: { slug: 'web' } })
    })

    it('edits the published document in a draft opened on that revision', async () => {
        server.published = {
            revisionId: 'r-0',
            number: 3,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 3 }
        }
        await render('/projects/web')

        expect(container.textContent).toContain('Published revision 3')
        await press('Edit in a draft')

        expect(sent('PUT', '/config/draft')[0]?.body).toEqual({ baseRevisionId: 'r-0', document: { v: 3 } })
    })

    it('puts the ink on what there is to do next with a draft', async () => {
        server.draft = draftAt(4)
        await render('/projects/web')

        expect(inked()).toEqual(['Publish'])

        await type(editor(), '{}')
        expect(inked()).toEqual(['Save'])
    })

    it('loads published history on demand and shows older documents without changing the draft', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-2', number: 2, publishedAt, document: { v: 2 } }
        server.draft = draftAt(3, { draft: true })
        server.revisions = [
            { ...server.published, status: 'published' },
            {
                revisionId: 'r-1',
                number: 1,
                publishedAt,
                status: 'superseded',
                document: { historical: true }
            }
        ]
        await render('/projects/web')
        expect(sent('GET', '/config/revisions')).toEqual([])
        const original = editor().value
        await press('Show revision history')
        expect(button('View revision 2')).toBeTruthy()
        await press('Load older revisions')
        expect(sent('GET', '/config/revisions?cursor=older%2B1')).toHaveLength(1)
        await press('View revision 1')
        expect(container.querySelector('[aria-label="Revision document"]')?.textContent).toContain(
            '"historical": true'
        )
        expect(editor().value).toBe(original)
        expect(sent('PUT', '/config/draft')).toEqual([])
        await press('Hide revision history')
        expect(container.querySelector('[aria-label="Revision document"]')).toBeNull()
    })

    /** A configuration published before a URL and a token alone were refused. */
    const leaked = {
        channels: [
            { id: 'url', kind: 'google_chat', target: 'https://hooks.example.test/T0/SECRETKEY' },
            { id: 'token', kind: 'google_chat', mode: 'webhook', target: 'AbC-SECRETKEY' },
            { id: 'good', kind: 'google_chat', target: 'spaces/AAAA' }
        ]
    }
    const note = 'A channel’s target reads (not shown) where it is not what the channel takes'
    const publishedWith = (document: unknown) => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-1', number: 1, publishedAt, document }
        server.revisions = [{ ...server.published, status: 'published' }]
    }
    /** What is printed of a document, read back. */
    const printed = (within: ParentNode) => JSON.parse(within.querySelector('pre')?.textContent ?? '')
    const targets = ['(not shown)', '(not shown)', 'spaces/AAAA']

    it('leaves a target that may be a credential out of an old revision, and says so', async () => {
        publishedWith(leaked)
        await render('/projects/web')
        await press('Show revision history')
        await press('View revision 1')
        const shown = container.querySelector('[aria-label="Revision document"]') as HTMLElement

        expect(printed(shown).channels.map((each: { target: string }) => each.target)).toEqual(targets)
        expect(shown.textContent).toContain(note)
        expect(shown.textContent).toContain('replace that webhook in the chat')
        expect(container.innerHTML).not.toContain('SECRETKEY')
        expect(sent('PUT', '/config/draft')).toEqual([])
    })

    it('says nothing under a document with nothing to leave out', async () => {
        publishedWith({ channels: [leaked.channels[2], { id: 'none', target: null }] })
        await render('/projects/web')
        await press('Show revision history')
        await press('View revision 1')
        const shown = container.querySelector('[aria-label="Revision document"]') as HTMLElement

        expect(printed(shown).channels).toEqual([leaked.channels[2], { id: 'none', target: null }])
        expect(shown.textContent).not.toContain(note)
    })

    it('leaves it out of the published document that someone who cannot change it reads', async () => {
        server.permissions = []
        publishedWith(leaked)
        await render('/projects/web')

        expect(printed(container).channels.map((each: { target: string }) => each.target)).toEqual(targets)
        expect(container.textContent).toContain(note)
        expect(container.innerHTML).not.toContain('SECRETKEY')
    })

    it('leaves it out of the document that waits for approval, in Thai too', async () => {
        await chooseLocale('th')
        onTestFinished(async () => {
            await chooseLocale('en', false)
        })
        server.draft = { ...draftAt(4, leaked), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')

        expect(container.textContent).toContain('ปลายทางที่เป็น (ไม่แสดง)')
        expect(container.innerHTML).not.toContain('SECRETKEY')
    })

    it('lists history for a member without offering documents they cannot open', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.permissions = []
        server.published = { revisionId: 'r-2', number: 2, publishedAt, document: { v: 2 } }
        server.revisions = [
            { revisionId: 'r-1', number: 1, publishedAt, status: 'superseded', document: { hidden: true } }
        ]
        await render('/projects/web')
        await press('Show revision history')
        expect(container.textContent).toContain('Superseded revision 1')
        expect(button('View revision 1')).toBeUndefined()
        expect(sent('GET', '/config/revisions/r-1')).toEqual([])
    })

    it('lets a project builder without organization-wide configure permission open a revision', async () => {
        server.permissions = []
        server.projectPermissions = ['project.configure']
        server.published = {
            revisionId: 'r-2',
            number: 2,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 2 }
        }
        server.revisions = [{ ...server.published, status: 'published' }]
        await render('/projects/web')
        await press('Show revision history')
        await press('View revision 2')
        expect(container.querySelector('[aria-label="Revision document"]')?.textContent).toContain('"v": 2')
        server.projectPermissions = []
        await refetchRevisions()
        expect(container.querySelector('[aria-label="Revision document"]')).toBeNull()
        expect(button('View revision 2')).toBeUndefined()
    })

    it('offers a document that failed to load again through Retry, and shows a refusal as the answer', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-2', number: 2, publishedAt, document: { v: 2 } }
        server.revisions = [
            { revisionId: 'r-1', number: 1, publishedAt, status: 'superseded', document: { v: 1 } }
        ]
        await render('/projects/web')
        await press('Show revision history')
        // Fails until the person asks again: the dashboard retries a retryable answer on its own first.
        server.documentProblem = {
            status: 503,
            times: 100,
            body: { code: 'config.revision_unavailable', detail: 'Could not load the published revision.' }
        }
        await press('View revision 1')
        const shown = () => container.querySelector('[aria-label="Revision document"]')

        expect(shown()?.querySelector('[role="alert"]')?.textContent).toContain('Could not load')
        expect(button('Retry revision document')).toBeTruthy()
        server.documentProblem = null
        await press('Retry revision document')
        expect(shown()?.textContent).toContain('"v": 1')

        // A revision that is not there: asking again is not what changes that.
        server.documentProblem = {
            status: 404,
            body: { code: 'not_found', detail: 'Choose a revision from this project’s published history.' }
        }
        await refetchRevisions()
        expect(shown()?.textContent).not.toContain('"v": 1')
        expect(shown()?.querySelector('[role="alert"]')?.textContent).toContain('Choose a revision')
        expect(button('Retry revision document')).toBeUndefined()
    })

    it('says a document is loading while its read is out', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-2', number: 2, publishedAt, document: { v: 2 } }
        server.revisions = [
            { revisionId: 'r-1', number: 1, publishedAt, status: 'superseded', document: { v: 1 } }
        ]
        let release = () => {}
        server.holdDocumentGet = new Promise((resolve) => {
            release = resolve
        })
        await render('/projects/web')
        await press('Show revision history')
        await press('View revision 1')
        expect(container.querySelector('[aria-label="Revision document"] [role="status"]')?.textContent).toBe(
            'Loading revision document…'
        )
        expect(document.activeElement?.textContent).toBe('Revision document')

        await act(async () => release())
        await settle()
        expect(container.querySelector('[aria-label="Revision document"]')?.textContent).toContain('"v": 1')
    })

    it('asks again who is signed in when a document read is refused, then hides what the role no longer allows', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-2', number: 2, publishedAt, document: { v: 2 } }
        server.revisions = [
            { revisionId: 'r-1', number: 1, publishedAt, status: 'superseded', document: { v: 1 } }
        ]
        await render('/projects/web')
        await press('Show revision history')
        const asked = sent('GET', '/api/v1/me').length

        // The role changed elsewhere: the server refuses, and what it refuses says the session may have.
        server.documentProblem = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'Your roles cannot change its configuration.' }
        }
        server.permissions = []
        await press('View revision 1')
        expect(sent('GET', '/api/v1/me')).toHaveLength(asked + 1)
        expect(container.querySelector('[aria-label="Revision document"]')).toBeNull()
        expect(button('View revision 1')).toBeUndefined()
        expect(listed()).toEqual(['Superseded revision 1'])
    })

    it('hides an open document once the role no longer allows opening one', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-2', number: 2, publishedAt, document: { v: 2 } }
        server.revisions = [
            { revisionId: 'r-1', number: 1, publishedAt, status: 'superseded', document: { v: 1 } }
        ]
        await render('/projects/web')
        await press('Show revision history')
        await press('View revision 1')
        expect(container.querySelector('[aria-label="Revision document"]')?.textContent).toContain('"v": 1')

        server.permissions = []
        await act(async () => {
            await queries.refetchQueries()
        })
        await settle()
        expect(container.querySelector('[aria-label="Revision document"]')).toBeNull()
        expect(button('View revision 1')).toBeUndefined()
    })

    it('offers history that failed to load again through Retry', async () => {
        server.published = {
            revisionId: 'r-2',
            number: 2,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 2 }
        }
        server.revisions = [{ ...server.published, status: 'published' }]
        // Fails until the person asks again: the dashboard retries a retryable answer on its own first.
        server.historyProblem = {
            status: 503,
            times: 100,
            body: { code: 'config.history_unavailable', detail: 'Could not load configuration history.' }
        }
        await render('/projects/web')
        await press('Show revision history')
        const noted = () =>
            container.querySelector('[aria-label="Revision history"] > [role="alert"]')?.textContent

        expect(noted()).toContain('Could not load configuration history')
        expect(container.textContent).not.toContain('No published revisions.')
        expect(button('Retry revision history')).toBeTruthy()

        server.historyProblem = null
        await press('Retry revision history')
        expect(noted()).toBeUndefined()
        expect(listed()).toEqual(['View revision 2 — Published revision 2'])
    })

    it('shows a refusal of the history as the answer, without a retry', async () => {
        server.historyProblem = {
            status: 404,
            body: { code: 'not_found', detail: 'There is no project web in this organization.' }
        }
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 1 }
        }
        await render('/projects/web')
        await press('Show revision history')
        expect(
            container.querySelector('[aria-label="Revision history"] > [role="alert"]')?.textContent
        ).toContain('There is no project web')
        expect(container.textContent).not.toContain('No published revisions.')
        expect(button('Retry revision history')).toBeUndefined()
        expect(sent('GET', '/config/revisions')).toHaveLength(1)
    })

    it('keeps what loaded when older revisions do not, asking for them again through the same button', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-2', number: 2, publishedAt, document: { v: 2 } }
        server.revisions = [
            { ...server.published, status: 'published' },
            { revisionId: 'r-1', number: 1, publishedAt, status: 'superseded', document: { v: 1 } }
        ]
        await render('/projects/web')
        await press('Show revision history')
        expect(listed()).toEqual(['View revision 2 — Published revision 2'])

        server.historyProblem = {
            status: 503,
            times: 100,
            body: { code: 'config.history_unavailable', detail: 'Try again with the same page parameters.' }
        }
        await press('Load older revisions')
        expect(
            container.querySelector('[aria-label="Revision history"] > [role="alert"]')?.textContent
        ).toContain('Could not load older revisions')
        expect(listed()).toEqual(['View revision 2 — Published revision 2'])
        expect(button('Retry revision history')).toBeUndefined()

        server.historyProblem = null
        await press('Load older revisions')
        expect(container.querySelector('[aria-label="Revision history"] > [role="alert"]')).toBeNull()
        expect(listed()).toEqual([
            'View revision 2 — Published revision 2',
            'View revision 1 — Superseded revision 1'
        ])
    })

    it('says when the history is empty', async () => {
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 1 }
        }
        await render('/projects/web')
        await press('Show revision history')
        expect(container.textContent).toContain('No published revisions.')
        expect(button('Load older revisions')).toBeUndefined()
    })

    it('lists the revision published from this page in a history that is already open', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-0', number: 1, publishedAt, document: { v: 1 } }
        server.revisions = [{ ...server.published, status: 'published' }]
        server.draft = draftAt(2, { v: 2 })
        await render('/projects/web')
        await press('Show revision history')
        expect(listed()).toEqual(['View revision 1 — Published revision 1'])

        await press('Publish')
        expect(container.textContent).toContain('Published as revision 2.')
        // The page read before is asked for again; the one before it is an older page now.
        expect(sent('GET', '/config/revisions')).toHaveLength(2)
        expect(listed()).toEqual(['View revision 2 — Published revision 2'])
        await press('Load older revisions')
        expect(listed()).toEqual([
            'View revision 2 — Published revision 2',
            'View revision 1 — Superseded revision 1'
        ])
        await press('View revision 2')
        expect(container.querySelector('[aria-label="Revision document"]')?.textContent).toContain('"v": 2')
    })

    it('lists the revision approved from this page in a history that is already open', async () => {
        const publishedAt = '2026-12-09T10:00:00.000Z'
        server.published = { revisionId: 'r-0', number: 1, publishedAt, document: { v: 1 } }
        server.revisions = [{ ...server.published, status: 'published' }]
        server.draft = { ...draftAt(4, { v: 2 }), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')
        await press('Show revision history')
        expect(listed()).toEqual(['View revision 1 — Published revision 1'])

        await press('Approve and publish')
        expect(container.textContent).toContain('Published as revision 2.')
        expect(sent('GET', '/config/revisions')).toHaveLength(2)
        await press('Load older revisions')
        expect(listed()).toEqual([
            'View revision 2 — Published revision 2',
            'View revision 1 — Superseded revision 1'
        ])
    })

    it.each(['before', 'after'] as const)(
        'updates the config when a history request hangs %s publish',
        async (when) => {
            server.published = {
                revisionId: 'r-0',
                number: 1,
                publishedAt: '2026-12-09T10:00:00.000Z',
                document: { v: 1 }
            }
            server.revisions = [{ ...server.published, status: 'published' }]
            server.draft = draftAt(2, { v: 2 })
            let release = () => {}
            const held = new Promise<void>((resolve) => {
                release = resolve
            })
            onTestFinished(() => release())
            await render('/projects/web')
            if (when === 'before') server.holdHistoryGet = held
            await press('Show revision history')
            if (when === 'after') server.holdHistoryGet = held
            await press('Publish')
            expect(container.textContent).toContain('Published revision 2,')
            expect(sent('GET', '/config/revisions')).toHaveLength(2)
            if (when === 'before') expect(listed()).toEqual(['View revision 2 — Published revision 2'])
            await act(async () => release())
            await settle()
            expect(listed()).toEqual(['View revision 2 — Published revision 2'])
        }
    )

    it('hides cached history and its open document when a refresh finds no project', async () => {
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 1 }
        }
        server.revisions = [{ ...server.published, status: 'published' }]
        await render('/projects/web')
        await press('Show revision history')
        await press('View revision 1')
        server.historyProblem = { status: 404, body: { code: 'not_found', detail: 'No project.' } }
        await refetchRevisions()
        expect(listed()).toEqual([])
        expect(container.querySelector('[aria-label="Revision document"]')).toBeNull()
        expect(container.textContent).toContain('No project.')
    })

    it('does not automatically retry a forbidden document when access still says it is allowed', async () => {
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 1 }
        }
        server.revisions = [{ ...server.published, status: 'published' }]
        server.documentProblem = {
            status: 403,
            times: 100,
            body: { code: 'auth.forbidden', detail: 'Refused.' }
        }
        await render('/projects/web')
        await press('Show revision history')
        await press('View revision 1')
        expect(sent('GET', '/config/revisions/r-1')).toHaveLength(1)
        expect(container.querySelector('[aria-label="Revision document"]')?.textContent).toContain('Refused.')
    })

    it('offers to retry a temporary access lookup failure and hides documents after the session ends', async () => {
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 1 }
        }
        server.revisions = [{ ...server.published, status: 'published' }]
        server.accessProblem = {
            status: 503,
            times: 100,
            body: { detail: 'Could not check revision access.' }
        }
        await render('/projects/web')
        await press('Show revision history')
        expect(container.textContent).toContain('Could not check revision access.')
        expect(button('View revision 1')).toBeUndefined()
        server.accessProblem = null
        await press('Retry checking your roles')
        await press('View revision 1')
        expect(container.querySelector('[aria-label="Revision document"] pre')).not.toBeNull()
        server.me = 'ended'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(container.querySelector('[aria-label="Revision history"]')).toBeNull()
        expect(container.textContent).toContain('Your session ended')
    })

    it('does not open a revision with another account’s session', async () => {
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 1 }
        }
        server.revisions = [{ ...server.published, status: 'published' }]
        await render('/projects/web')
        await press('Show revision history')
        server.userId = 'u-other'
        await press('View revision 1')
        expect(container.textContent).toContain('signed in since this page opened')
        expect(container.querySelector('[aria-label="Revision document"]')).toBeNull()
    })

    it('opens history while the draft is still loading', async () => {
        let release = () => {}
        server.holdDraftGet = new Promise((resolve) => {
            release = resolve
        })
        onTestFinished(() => release())
        await render('/projects/web')
        await press('Show revision history')
        expect(container.textContent).toContain('No published revisions.')
    })

    it('saves over the ETag it read, and says where the text stops being JSON', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 2,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: { reason: 'Rename it', by: 'u-admin', at: '2026-12-10T09:00:00.000Z' },
            changeSummary: null,
            baseRevisionId: null
        }
        await render('/projects/web')

        expect(container.querySelector('[role="note"]')?.textContent).toContain('Rename it')
        expect(button('Save')?.disabled).toBe(true)

        await type(editor(), '{"v": ')
        expect(button('Publish')?.disabled).toBe(true)
        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('The document is not JSON')
        expect(sent('PUT', '/config/draft')).toEqual([])

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(sent('PUT', '/config/draft')[0]).toMatchObject({
            ifMatch: '"r-1.2"',
            body: { document: { v: 2 } }
        })
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Saved.')
        expect(button('Publish')?.disabled).toBe(false)
    })

    it('lists where a save was refused for a target, and keeps what was typed', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        const path = 'channels[releases].target'
        server.once = {
            status: 422,
            body: {
                code: 'config.target_refused',
                detail: 'Nothing was saved. Write the target of each channel listed in errors.',
                errors: [{ code: 'CFG-611', severity: 'error', path, message: 'The target holds a URL.' }]
            }
        }

        await type(editor(), '{"v": 2}')
        await press('Save')

        expect(container.querySelector('.issues')?.textContent).toContain(path)
        expect(container.querySelector('.issues')?.textContent).toContain('The target holds a URL.')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'A channel’s target is not accepted, as listed here.'
        )
        expect(container.textContent).not.toContain('listed in errors')
        expect(editor().value).toBe('{"v": 2}')
        expect(sent('PUT', '/config/draft')).toHaveLength(1)

        // Mended, it saves, and the list goes.
        await type(editor(), '{"v": 3}')
        await press('Save')
        expect(sent('PUT', '/config/draft')).toHaveLength(2)
        expect(container.textContent).not.toContain(path)
    })

    it('offers to load the latest draft when someone saved first', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 1,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: null,
            changeSummary: null,
            baseRevisionId: null
        }
        await render('/projects/web')
        // Someone else saves meanwhile.
        server.draft = { ...server.draft, draftVersion: 2, document: { v: 'theirs' } }

        await type(editor(), '{"v": "mine"}')
        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'Someone else changed the draft since you loaded it'
        )

        await press('Load the latest configuration')
        expect(JSON.parse(editor().value)).toEqual({ v: 'theirs' })
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('shows what the checks found, and publishes once its warnings are acknowledged', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 1,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: null,
            changeSummary: null,
            baseRevisionId: null
        }
        server.check = {
            valid: false,
            errors: [
                {
                    code: 'TPL-110',
                    severity: 'error',
                    path: 'rules[hotfix].reason',
                    message: '`actor` is not available here'
                }
            ],
            warnings: []
        }
        await render('/projects/web')

        await press('Check')
        expect(container.textContent).toContain('rules[hotfix].reason')
        expect(container.textContent).toContain('(TPL-110)')

        const warning = {
            code: 'CFG-711',
            severity: 'warning',
            path: 'project.defaultChannel',
            message: 'No channel gets cards'
        }
        server.publish = {
            status: 422,
            body: {
                code: 'config.unacknowledged_warnings',
                detail: 'Read the warnings first.',
                warnings: [warning]
            }
        }
        await press('Publish')
        expect(container.textContent).toContain('No channel gets cards')
        expect(sent('POST', '/config/publish')[0]).toMatchObject({
            ifMatch: '"r-1.1"',
            body: { acknowledgeWarnings: false }
        })

        server.publish = 'published'
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
        await press('Publish')
        expect(sent('POST', '/config/publish')[1]?.body).toEqual({ acknowledgeWarnings: true })
        expect(container.textContent).toContain('Published as revision 1.')
        expect(container.textContent).toContain('Published revision 1')
    })

    it('sends a protected change for approval, which its author may withdraw', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 1,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: null,
            changeSummary: null,
            baseRevisionId: null
        }
        server.publish = 'pending'
        await render('/projects/web')

        await press('Publish')
        expect(container.textContent).toContain('Sent for approval.')
        expect(container.textContent).toContain('Waiting for approval')
        expect(button('Approve and publish')).toBeUndefined()

        await press('Withdraw to edit it')
        expect(sent('POST', '/revisions/r-1/reject')[0]).toMatchObject({ ifMatch: '"r-1.1"', body: {} })
        expect(editor()).not.toBeNull()
    })

    it('lets someone else send it back with what to change', async () => {
        const pending: OpenRevision = {
            id: 'r-1',
            status: 'pending_approval',
            draftVersion: 4,
            document: { v: 1 },
            editors: ['u-author'],
            rejection: null,
            changeSummary: { added: 1, removed: 0, changed: 0, touchesProtected: true },
            baseRevisionId: null
        }
        server.draft = pending
        await render('/projects/web')

        expect(container.textContent).toContain('1 added, 0 removed, 0 changed')
        expect(button('Send back')?.disabled).toBe(true)
        await type(container.querySelector('textarea') as HTMLTextAreaElement, 'Needs two approvals')
        await press('Send back')
        expect(sent('POST', '/revisions/r-1/reject')[0]).toMatchObject({
            ifMatch: '"r-1.4"',
            body: { reason: 'Needs two approvals' }
        })
    })

    it('says at once that it was asked to check too often, and does not ask again by itself', async () => {
        server.draft = { ...draftAt(4), status: 'pending_approval', editors: ['u-author'] }
        server.once = {
            status: 429,
            body: { code: 'rate_limited', detail: 'Wait a minute, then try again.' }
        }
        await render('/projects/web')

        expect(sent('POST', '/config/validate')).toHaveLength(1)
        expect(container.textContent).toContain('Wait a minute, then try again.')
        expect(button('Approve and publish')?.disabled).toBe(true)

        await press('Retry check')
        expect(sent('POST', '/config/validate')).toHaveLength(2)
        expect(button('Approve and publish')?.disabled).toBe(false)
    })

    it('asks again by itself after a check that failed for a moment', async () => {
        server.draft = { ...draftAt(4), status: 'pending_approval', editors: ['u-author'] }
        server.once = { status: 503, body: { code: 'unavailable', detail: 'Try again.' } }
        await render('/projects/web')

        expect(sent('POST', '/config/validate')).toHaveLength(2)
        expect(button('Approve and publish')?.disabled).toBe(false)
    })

    it('lets someone else approve it, once they have read its warnings', async () => {
        server.draft = {
            id: 'r-1',
            status: 'pending_approval',
            draftVersion: 4,
            document: { v: 1 },
            editors: ['u-author'],
            rejection: null,
            changeSummary: { added: 1, removed: 0, changed: 0, touchesProtected: true },
            baseRevisionId: null
        }
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                {
                    code: 'CFG-711',
                    severity: 'warning',
                    path: 'project.defaultChannel',
                    message: 'No channel gets cards'
                }
            ]
        }
        await render('/projects/web')

        // The approver reads what the checks find in this very version before approving it.
        expect(sent('POST', '/config/validate')[0]).toMatchObject({ body: {}, ifMatch: '"r-1.4"' })
        expect(container.textContent).toContain('No channel gets cards')
        expect(button('Approve and publish')?.disabled).toBe(true)
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
        await press('Approve and publish')
        expect(sent('POST', '/revisions/r-1/approve')[0]).toMatchObject({
            ifMatch: '"r-1.4"',
            body: { acknowledgeWarnings: true }
        })
        expect(container.textContent).toContain('Published as revision 1.')
    })

    const newlySent = {
        code: 'CFG-719',
        severity: 'warning',
        path: 'actions[deploy].executor.config.headers',
        message: 'Would send the project’s own value of `TOKEN`'
    }
    const noChannel = { code: 'CFG-711', severity: 'warning', path: 'project', message: 'No channel' }
    const checkedWith = (warnings: unknown[], confirmProductionValues = 'code-1') => ({
        valid: true,
        errors: [],
        warnings,
        confirmProductionValues
    })
    const ticks = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    const tick = (at: number) => act(async () => ticks()[at]?.click())
    const published = () => sent('POST', '/config/publish').map((request) => request.body)

    it('lists newly sent values apart, above the rest, with a tick that says so to exactly those', async () => {
        server.draft = draftAt(1)
        server.check = checkedWith([noChannel, newlySent])
        await render('/projects/web')
        await press('Check')

        const said = container.textContent ?? ''
        const title = 'These values of the project’s own would newly be used for a protected environment'
        expect(said).toContain(title)
        expect(said.indexOf(title)).toBeLessThan(said.indexOf('Warnings'))
        expect(said.indexOf('own value of `TOKEN`')).toBeLessThan(said.indexOf('No channel'))
        expect(ticks()).toHaveLength(2)

        // The tick to the warnings says nothing of the values.
        server.publish = {
            status: 422,
            body: {
                code: 'config.unconfirmed_values',
                detail: 'Read those warnings.',
                warnings: [noChannel, newlySent],
                confirmProductionValues: 'code-1'
            }
        }
        await tick(1)
        await press('Publish')
        expect(published()).toEqual([{ acknowledgeWarnings: true }])
        expect(alert()).toContain('There are values to confirm.')

        server.publish = 'published'
        await tick(0)
        await press('Publish')
        expect(published()[1]).toEqual({ acknowledgeWarnings: true, confirmProductionValues: 'code-1' })
    })

    it('takes a tick to the values for nothing else', async () => {
        server.draft = draftAt(1)
        server.check = checkedWith([noChannel, newlySent])
        await render('/projects/web')
        await press('Check')
        await tick(0)
        await press('Publish')

        expect(published()).toEqual([{ acknowledgeWarnings: false, confirmProductionValues: 'code-1' }])
    })

    it('forgets the tick to the values once the text they were told of changes', async () => {
        server.draft = draftAt(1)
        server.check = checkedWith([newlySent])
        await render('/projects/web')
        await press('Check')
        await tick(0)
        await type(editor(), '{"v": "another"}')
        await press('Check')

        expect(ticks()[0]?.checked).toBe(false)
    })

    it('does not send again after a passkey what was refused before a tick was taken back', async () => {
        server.passkey = true
        server.draft = { ...draftAt(4), status: 'pending_approval', editors: ['u-author'] }
        server.check = checkedWith([newlySent])
        await render('/projects/web')
        await tick(0)
        server.once = { status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } }
        await press('Approve and publish')
        expect(inked()).toEqual(['Confirm with your passkey'])
        await tick(0)

        expect(button('Confirm with your passkey')).toBeUndefined()
    })

    it('takes the one tick there is where newly sent values are all there is', async () => {
        server.draft = draftAt(1)
        server.check = checkedWith([newlySent])
        await render('/projects/web')
        await press('Check')

        expect(ticks()).toHaveLength(1)
        expect(container.textContent).not.toContain('I have read the warnings')
        await tick(0)
        await press('Publish')

        expect(published()).toEqual([{ acknowledgeWarnings: false, confirmProductionValues: 'code-1' }])
    })

    it.each(['draft', 'pending_approval'] as const)(
        'lists the values with no tick while errors stop the %s',
        async (status) => {
            server.draft = { ...draftAt(4), status, editors: ['u-author'] }
            server.check = {
                valid: false,
                errors: [{ code: 'CFG-204', severity: 'error', path: 'actions', message: 'Unknown type' }],
                warnings: [newlySent]
            }
            await render('/projects/web')
            if (status === 'draft') await press('Check')

            expect(container.textContent).toContain('own value of `TOKEN`')
            expect(ticks()).toEqual([])
        }
    )

    it('asks again where the values are others than were ticked', async () => {
        server.draft = draftAt(1)
        server.check = checkedWith([newlySent])
        await render('/projects/web')
        await press('Check')
        await tick(0)
        server.publish = {
            status: 422,
            body: {
                code: 'config.unconfirmed_values',
                detail: 'Read those warnings.',
                warnings: [{ ...newlySent, message: 'Would send another value of `TOKEN`' }],
                confirmProductionValues: 'code-2'
            }
        }
        await press('Publish')

        expect(container.textContent).toContain('another value of `TOKEN`')
        expect(ticks()[0]?.checked).toBe(false)
        server.publish = 'published'
        await press('Publish')
        expect(published()[1]).toEqual({ acknowledgeWarnings: false })
    })

    it('does not let an approver approve until the values are ticked', async () => {
        server.draft = { ...draftAt(4), status: 'pending_approval', editors: ['u-author'] }
        server.check = checkedWith([newlySent, noChannel])
        await render('/projects/web')
        const approve = () => button('Approve and publish') as HTMLButtonElement

        await tick(1)
        expect(approve().disabled).toBe(true)
        await tick(0)
        expect(approve().disabled).toBe(false)
        await tick(1)
        expect(approve().disabled).toBe(true)
        await tick(1)
        await press('Approve and publish')

        expect(sent('POST', '/revisions/r-1/approve')[0]?.body).toEqual({
            acknowledgeWarnings: true,
            confirmProductionValues: 'code-1'
        })
    })

    it.each([
        ['approving', 'pending_approval', 'Approve and publish', '/revisions/r-1/approve'],
        ['publishing', 'draft', 'Publish', '/config/publish']
    ] as const)(
        'asks for a passkey when %s needs one, keeping what was ticked',
        async (doing, status, label, path) => {
            server.passkey = true
            server.draft = { ...draftAt(4), status, editors: ['u-author'] }
            server.check = {
                valid: true,
                errors: [],
                warnings: [{ code: 'CFG-711', severity: 'warning', path: 'project', message: 'No channel' }]
            }
            await render('/projects/web')
            if (status === 'draft') await press('Check')
            const ticked = () => container.querySelector('input[type="checkbox"]') as HTMLInputElement
            await act(async () => ticked().click())
            server.once = { status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } }

            await press(label)

            expect(alert()).toContain(`${doing} it needs a passkey confirmation. Nothing was done.`)
            // A provider sign-in would confirm nothing.
            expect(container.querySelector('a[href="/login"]')).toBeNull()
            expect(ticked().checked).toBe(true)
            // Pressing the same again would only be refused again: the ink is on confirming.
            expect(inked()).toEqual(['Confirm with your passkey'])

            await press('Confirm with your passkey')

            expect(passkey.signIn).toHaveBeenCalled()
            const [refused, taken] = sent('POST', path)
            expect(taken).toMatchObject({ ifMatch: refused?.ifMatch, body: { acknowledgeWarnings: true } })
            expect(container.textContent).toContain('Published as revision 1.')
        }
    )

    const needsConfirmation = { status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } }

    it.each([
        ['stays', 2],
        ['is left', 1]
    ])('holds the editor still while a passkey is asked for; the page %s', async (what, posted) => {
        server.draft = draftAt(1)
        server.passkey = true
        const router = await render('/projects/web')
        server.once = needsConfirmation
        await press('Publish')
        let answer = () => {}
        passkey.signIn.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    answer = resolve
                })
        )

        await press('Confirm with your passkey')

        expect(editor().disabled).toBe(true)
        for (const label of ['Check', 'Publish', 'Discard']) expect(button(label)?.disabled).toBe(true)

        if (what === 'is left') await act(async () => router.navigate({ to: '/' }))
        await act(async () => answer())
        await settle()
        expect(sent('POST', '/publish')).toHaveLength(posted)
    })

    it('sends what it sends again for the person the page is for, whom the server checks', async () => {
        server.draft = draftAt(1)
        server.passkey = true
        await render('/projects/web')
        server.once = needsConfirmation
        await press('Publish')

        await press('Confirm with your passkey')

        expect(sent('POST', '/publish').map((each) => each.viewer)).toEqual(['u-owner', 'u-owner'])
    })

    it('says the browser is signed out when no one is signed in after confirming', async () => {
        server.draft = draftAt(1)
        server.passkey = true
        await render('/projects/web')
        server.once = needsConfirmation
        await press('Publish')
        passkey.signIn.mockImplementationOnce(async () => {
            server.me = 'ended'
        })

        await press('Confirm with your passkey')

        expect(container.textContent).toContain('signed out now, so nothing was sent again')
        expect(sent('POST', '/publish')).toHaveLength(1)
    })

    it('says why a confirmation failed in the language shown when it is drawn', async () => {
        server.draft = draftAt(1)
        server.passkey = true
        await render('/projects/web')
        server.once = needsConfirmation
        await press('Publish')
        passkey.signIn.mockImplementationOnce(async () => {
            server.me = 'ended'
        })

        await press('Confirm with your passkey')
        expect(container.textContent).toContain('signed out now')

        await chooseLocale('th')
        await settle()
        expect(container.textContent).toContain('เบราว์เซอร์นี้ออกจากระบบแล้ว')
        await chooseLocale('en', false)
        await settle()
    })

    it("marks the server's own reason as English inside the Thai of a publish it cannot confirm", async () => {
        const why = 'passkeys cannot work at http://grant.lan: serve Grant over https'
        const detail = `Publishing needs a passkey, and this server cannot take one: ${why}.`
        server.draft = draftAt(1)
        await render('/projects/web')
        server.once = {
            status: 403,
            body: {
                code: 'auth.passkey_unavailable',
                detail,
                words: { id: 'auth.passkey_unavailable.config', params: { minutes: 10, why } }
            }
        }
        await press('Publish')
        expect(container.textContent).toContain(detail)

        await chooseLocale('th')
        await settle()
        const quoted = [...container.querySelectorAll('[lang="en"]')].find((each) => each.textContent === why)
        expect(quoted?.parentElement?.textContent).toContain(`รับ Passkey ไม่ได้: ${why} ให้ผู้ดูแลระบบ Grant แก้`)
        await chooseLocale('en', false)
        await settle()
    })

    it('offers no confirmation once what was ticked has changed since the refusal', async () => {
        server.draft = draftAt(1)
        server.passkey = true
        server.check = {
            valid: true,
            errors: [],
            warnings: [{ code: 'CFG-711', severity: 'warning', path: 'project', message: 'No channel' }]
        }
        await render('/projects/web')
        await press('Check')
        const tick = () =>
            act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
        await tick()
        server.once = needsConfirmation
        await press('Publish')
        expect(button('Confirm with your passkey')).toBeDefined()

        await tick()
        expect(button('Confirm with your passkey')).toBeUndefined()
        expect(inked()).toEqual(['Publish'])

        await tick()
        expect(button('Confirm with your passkey')).toBeDefined()
    })

    it('sends nothing again when the passkey signed in someone else, once the session had ended', async () => {
        server.draft = draftAt(1)
        server.passkey = true
        await render('/projects/web')
        server.once = { status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } }
        await press('Publish')
        passkey.signIn.mockImplementationOnce(async () => {
            server.userId = 'u-other'
        })

        await press('Confirm with your passkey')

        expect(sent('POST', '/config/publish')).toHaveLength(1)
        expect(container.textContent).not.toContain('Published as revision 1.')
    })

    it('offers nothing to confirm while the session works in no organization', async () => {
        server.draft = draftAt(1)
        server.passkey = true
        await render('/projects/web')
        server.once = { status: 403, body: { code: 'auth.step_up_required', detail: 'Confirm.' } }
        await press('Publish')

        server.working = null
        const asked = () => act(async () => queries.refetchQueries({ queryKey: ['me'] }))
        await asked()
        await settle()

        expect(container.textContent).toContain('This session works in no organization now')
        expect(container.textContent).not.toContain('needs a passkey confirmation')
        expect(button('Confirm with your passkey')).toBeUndefined()

        server.working = 'o-1'
        await asked()
        await settle()
        await press('Publish')
        expect(container.textContent).toContain('Published as revision 1.')
    })

    it('blocks approval from cached findings when the reviewed draft changed', async () => {
        server.draft = { ...draftAt(4), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')
        expect(button('Approve and publish')?.disabled).toBe(false)
        server.draft = { ...draftAt(5), status: 'pending_approval', editors: ['u-author'] }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['check'] })
        })
        await settle()
        expect(button('Approve and publish')?.disabled).toBe(true)
        await press('Load latest draft for review')
        expect(button('Approve and publish')?.disabled).toBe(false)
        expect(sent('POST', '/config/validate').at(-1)?.ifMatch).toBe('"r-1.5"')
    })

    it('asks before discarding everyone’s edits', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 1,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: null,
            changeSummary: null,
            baseRevisionId: null
        }
        const answers = [false, true]
        Object.defineProperty(window, 'confirm', {
            value: () => answers.shift(),
            configurable: true,
            writable: true
        })
        onTestFinished(() => {
            Reflect.deleteProperty(window, 'confirm')
        })
        await render('/projects/web')

        server.once = { status: 409, body: { code: 'config.rebase_required', detail: 'Rebase.' } }
        await press('Publish')
        const said = container.querySelector('[role="alert"]')?.textContent

        // Cancelling changes nothing, not even what the page was saying.
        await press('Discard')
        expect(sent('DELETE', '/config/draft')).toEqual([])
        expect(container.querySelector('[role="alert"]')?.textContent).toBe(said)
        expect(said).toContain('discard this draft')
        await press('Discard')
        expect(sent('DELETE', '/config/draft')[0]?.ifMatch).toBe('"r-1.1"')
        expect(button('Start a draft')).toBeDefined()
        // What was discarded stays to copy into the next draft, apart from edits of this person's, of which
        // there were none: leaving asks nothing.
        expect(
            (container.querySelector('textarea[aria-label="The discarded draft"]') as HTMLTextAreaElement)
                ?.value
        ).toBe('{\n  "v": 1\n}')
        expect(container.querySelector('textarea[aria-label="Your edits, not saved"]')).toBeNull()
    })

    it('shows a member what is published, and nothing to change', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 2,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 2 }
        }
        await render('/projects/web')

        expect(container.textContent).toContain('can read the configuration, not change it')
        // A project made by an owner may have no project admin.
        expect(container.textContent).toContain(
            'A project admin, or an owner or admin of the organization, can give you the builder role.'
        )
        expect(container.querySelector('pre')?.textContent).toContain('"v": 2')
        expect(sent('GET', '/config/draft')).toEqual([])
        expect([...container.querySelectorAll('button')].map((item) => item.textContent)).toEqual([
            'Show revision history'
        ])
    })
})

describe('a project configuration, by the roles in the project', () => {
    const inProject = (...permissions: string[]) => {
        server.permissions = []
        server.projectPermissions = permissions
    }

    it('lets a builder of the project write and publish, whatever their role in the organization', async () => {
        inProject('project.configure', 'project.publish')
        server.draft = draftAt(1)
        await render('/projects/web')
        expect(container.textContent).not.toContain('can read the configuration, not change it')

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(sent('PUT', '/config/draft')).toHaveLength(1)
        await press('Publish')
        expect(sent('POST', '/config/publish')).toHaveLength(1)
    })

    it('says why when the role in the project cannot be read, and offers no editing', async () => {
        server.draft = draftAt(1)
        server.accessProblem = {
            status: 500,
            body: { code: 'internal', detail: 'Down for a moment.' },
            // Every try of the read.
            times: 99
        }
        await render('/projects/web')

        expect(alert()).toContain('Down for a moment.')
        expect(editor()).toBeNull()
        // Nothing is said of a role that is not known.
        expect(container.textContent).not.toContain('can read the configuration, not change it')
        expect(sent('GET', '/config/draft')).toEqual([])
    })

    it('reads the role again after a refusal, and stops offering what it no longer allows', async () => {
        inProject('project.configure', 'project.publish')
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        inProject()
        server.once = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'Your role in this project cannot change it.' }
        }
        await press('Save')

        expect(editor()).toBeNull()
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })
})

describe('a project configuration, while the roles cannot be read', () => {
    const unread = {
        status: 500,
        body: { code: 'internal', detail: 'Your roles could not be read.' },
        times: 99
    }
    const askAgain = async () => {
        await act(async () => {
            void queries.refetchQueries({ queryKey: ['project-access'] })
        })
        await settle()
    }

    it('keeps what it showed while they are asked for again, and shows the editor once they come', async () => {
        server.published = {
            revisionId: 'r-0',
            number: 2,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 2 }
        }
        server.draft = draftAt(1)
        server.accessProblem = { ...unread }
        await render('/projects/web')
        let release = () => {}
        server.holdAccessGet = new Promise((resolve) => {
            release = resolve
        })

        await askAgain()

        expect(container.querySelector('pre')?.textContent).toContain('"v": 2')
        expect(container.textContent).not.toContain('Loading…')
        expect(alert()).toContain('Your roles could not be read.')
        expect(button('Checking…')?.getAttribute('aria-disabled')).toBe('true')

        server.accessProblem = null
        await act(async () => release())
        await settle()
        await askAgain()

        expect(editor()).not.toBeNull()
        expect(alert()).not.toContain('Your roles could not be read.')
    })

    const published = {
        revisionId: 'r-0',
        number: 2,
        publishedAt: '2026-12-09T10:00:00.000Z',
        document: { v: 2 }
    }
    const refusal = { status: 403, body: { code: 'auth.forbidden', detail: 'You may not.' }, times: 99 }

    it('says so, with the way to ask again, when the configuration could not be read either', async () => {
        server.configFailures = 99
        server.accessProblem = { ...unread }
        await render('/projects/web')

        expect(container.textContent).toContain('Down for a moment.')
        expect(container.textContent).toContain('Your roles could not be read.')
        expect(button('Retry checking your roles')).toBeDefined()
    })

    it('says once that a project is not there', async () => {
        server.gone = true
        await render('/projects/web')

        expect(container.textContent?.split('There is no project web')).toHaveLength(2)
        expect(button('Retry checking your roles')).toBeUndefined()
    })

    it('does not open read-only without a word over a failure another part of the site met', async () => {
        server.published = published
        server.projects = [{ id: 'p-1', slug: 'web', name: 'Web', archived: true }]
        server.accessProblem = { ...unread }
        const router = await render('/projects/web/releases')
        server.holdAccessGet = new Promise(() => {})

        await act(async () => router.navigate({ to: '/projects/$project', params: { project: 'web' } }))
        await settle()

        expect(container.textContent).toMatch(/Loading…|Your roles could not be read\./)
    })

    it('keeps the editor over a later failure, and says the roles could not be checked again', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        server.accessProblem = { ...unread }
        await askAgain()

        expect(editor()).not.toBeNull()
        expect(alert()).toContain('Your roles could not be checked again')
        expect(alert()).not.toContain('cannot say what you may change')
        expect(button('Retry checking your roles')).toBeDefined()
    })

    it('offers no retry of a refusal, and no editor over one, whatever was held', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')
        server.accessProblem = { ...refusal }
        await askAgain()

        expect(editor()).toBeNull()
        expect(alert()).toContain('You may not.')
        expect(button('Retry checking your roles')).toBeUndefined()
        expect(container.textContent).not.toContain('can read the configuration, not change it')
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('has the gate look again when the read says the session ended', async () => {
        await render('/projects/web')
        server.me = 'ended'
        server.accessProblem = { status: 401, body: { code: 'unauthenticated', detail: 'Sign in.' } }
        await askAgain()

        expect(container.textContent).toContain('Your session ended')
    })

    const readAll = async () => {
        await act(async () => {
            void queries.refetchQueries()
        })
        await settle()
    }

    it('keeps the editor and its edits through a session that ends, and saves once signed in again', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')
        server.me = 'ended'
        await readAll()

        expect(container.textContent).toContain('Your session ended. Nothing here can be saved until you')
        expect(editor().value).toBe('{"v": "mine"}')
        expect(container.textContent).not.toContain('can read the configuration, not change it')
        // Asking again is no use until the page may go on.
        expect(button('Retry checking your roles')?.disabled).toBe(true)

        server.me = 'ok'
        await readAll()

        expect(alert()).not.toContain('Your roles could not be checked again')
        expect(editor().value).toBe('{"v": "mine"}')
        await press('Save')
        expect(server.draft?.document).toEqual({ v: 'mine' })
    })

    it('keeps the editor, and offers to ask again, where the project is no longer under this name', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')
        server.accessProblem = { status: 404, body: { code: 'not_found', detail: 'No project.' }, times: 99 }
        await askAgain()

        expect(editor().value).toBe('{"v": "mine"}')
        expect(alert()).toContain('Your roles could not be checked again')
        expect(button('Retry checking your roles')?.disabled).toBe(false)
    })

    it('stays refused through a later failure, until a read says otherwise', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        server.accessProblem = { ...refusal }
        await askAgain()
        server.accessProblem = { ...unread }
        await askAgain()

        expect(editor()).toBeNull()
        expect(alert()).toContain('You may not.')
        expect(button('Retry checking your roles')).toBeUndefined()

        server.accessProblem = null
        await askAgain()

        expect(editor()).not.toBeNull()
    })

    it('asks nothing for a stopped page', async () => {
        server.accessProblem = { ...unread }
        await render('/projects/web')
        server.working = 'o-2'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()

        // The configuration page says nothing but what stopped it: its links' note is the one left to ask.
        expect(button('Retry checking your roles')).toBeUndefined()
    })

    it.each([
        ['an open document through a failed read of the roles', unread, true],
        ['no document once the roles are refused', refusal, false]
    ])('keeps %s', async (_, problem, kept) => {
        server.published = published
        server.revisions = [{ ...published, status: 'published' }]
        await render('/projects/web')
        await press('Show revision history')
        await press('View revision 2')
        server.accessProblem = { ...problem }
        await askAgain()

        expect(container.querySelector('[aria-label="Revision document"] pre') !== null).toBe(kept)
    })

    it('offers no draft button from what an earlier visit read, until the draft is read again', async () => {
        server.published = published
        const router = await render('/projects/web')
        expect(button('Edit in a draft')).toBeDefined()
        await act(async () => router.navigate({ to: '/projects' }))
        await settle()

        // Another person makes one. The page opens without the roles, which come later, and the read of the
        // draft is slow to answer.
        server.draft = draftAt(1)
        server.accessProblem = { ...unread }
        await act(async () => router.navigate({ to: '/projects/$project', params: { project: 'web' } }))
        await settle()
        let release = () => {}
        server.holdDraftGet = new Promise((resolve) => {
            release = resolve
        })
        server.accessProblem = null
        await press('Retry checking your roles')

        expect(button('Edit in a draft')).toBeUndefined()
        expect(container.textContent).toContain('Loading the draft…')
        await act(async () => release())
        await settle()
        expect(editor()).not.toBeNull()
    })

    it('asks for them again from its button', async () => {
        server.draft = draftAt(1)
        server.accessProblem = { ...unread }
        await render('/projects/web')
        expect(editor()).toBeNull()

        server.accessProblem = null
        await press('Retry checking your roles')

        expect(editor()).not.toBeNull()
    })

    it('reads them once for the revision history too, which keeps its document', async () => {
        server.published = {
            revisionId: 'r-0',
            number: 2,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 2 }
        }
        server.revisions = [{ ...server.published, status: 'published' }]
        await render('/projects/web')
        const asked = sent('GET', '/projects/web/me').length

        await press('Show revision history')
        await press('View revision 2')
        expect(sent('GET', '/projects/web/me')).toHaveLength(asked)

        await askAgain()
        expect(container.querySelector('[aria-label="Revision document"] pre')).not.toBeNull()
    })
})

describe('a project configuration, kept honest', () => {
    it('saves over the version it showed, even when a newer one arrives while editing', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        // Someone else saves, and the page refetches in the background (window focus, say).
        server.draft = draftAt(2, { v: 'theirs' })
        await act(async () => queries.invalidateQueries({ queryKey: ['draft'] }))
        await settle()
        expect(JSON.parse(editor().value)).toEqual({ v: 'mine' })
        expect(container.textContent).toContain('Someone saved a newer version of the draft')

        await press('Save')
        expect(sent('PUT', '/config/draft')[0]?.ifMatch).toBe('"r-1.1"')
        expect(server.draft?.document).toEqual({ v: 'theirs' })
    })

    it('shows the saved text at once, without a stale moment', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        const reads = sent('GET', '/config/draft').length

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(JSON.parse(editor().value)).toEqual({ v: 2 })
        // One read after it, to learn whether anyone acted since; the text came from the save's answer.
        expect(sent('GET', '/config/draft')).toHaveLength(reads + 1)
    })

    it('forgets an acknowledgement once the document changes', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                {
                    code: 'CFG-711',
                    severity: 'warning',
                    path: 'project.defaultChannel',
                    message: 'No channel'
                }
            ]
        }
        await render('/projects/web')
        await press('Check')
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())

        await type(editor(), '{"v": 2}')
        await press('Save')
        await press('Publish')
        expect(sent('POST', '/config/publish')[0]?.body).toEqual({ acknowledgeWarnings: false })
    })

    it('follows the project to its new slug when publishing renames it', async () => {
        server.draft = draftAt(1, { project: { slug: 'shop', name: 'Shop' } })
        server.renamedTo = 'shop'
        const router = await render('/projects/web')

        await press('Publish')
        expect(router.state.location.pathname).toBe('/projects/shop')
        expect(container.textContent).toContain('Published as revision 1.')
        // Shown once: the old URL is replaced, and a reload of the new one does not carry the notice again.
        expect(router.history.length).toBe(1)
        expect(router.state.location.state.notice).toBeUndefined()
    })

    it('names a first draft after the project, even from a URL with its id', async () => {
        await render('/projects/p-1')

        await press('Start a draft')
        expect(sent('PUT', '/config/draft')[0]?.body).toMatchObject({
            document: { project: { slug: 'web', name: 'Web' } }
        })
    })

    it('offers nothing to start when the project cannot be read', async () => {
        await render('/projects/typo')

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('There is no project typo')
        expect(container.textContent).not.toContain('Nothing is published yet')
        expect(button('Start a draft')).toBeUndefined()
    })

    it('offers the latest when the draft went for approval meanwhile', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": 2}')
        server.draft = { ...draftAt(1), status: 'pending_approval', editors: ['u-author'] }

        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'The draft was sent for approval meanwhile'
        )
        await press('Load the latest configuration')
        expect(container.textContent).toContain('Waiting for approval')
    })

    it('says who approves a change that does not touch a protected environment', async () => {
        server.draft = {
            ...draftAt(1),
            status: 'pending_approval',
            editors: ['u-author'],
            changeSummary: { added: 0, removed: 0, changed: 1, touchesProtected: false }
        }
        await render('/projects/web')

        expect(container.textContent).toContain(
            'Someone else who can publish approves it (0 added, 0 removed, 1 changed).'
        )
        expect(container.textContent).not.toContain('protected')
    })

    it.each(['Check', 'Save'])('does not send an overflowing number on %s', async (operation) => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"actions":[{"executor":{"config":{"value":1e400}}}]}')
        await press(operation)
        expect(alert()).toContain('outside the supported JSON range')
        expect(sent('POST', '/config/validate')).toEqual([])
        expect(sent('PUT', '/config/draft')).toEqual([])
    })

    it('does not send deeply nested configuration JSON', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), `{"value":${'['.repeat(100)}0${']'.repeat(100)}}`)
        await press('Check')
        expect(alert()).toContain('nested too deeply')
        expect(sent('POST', '/config/validate')).toEqual([])
    })

    it('says what to do when the text is no document, or the ETag never arrives', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')

        await type(editor(), '[]')
        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('must be a JSON object')

        server.stripEtag = true
        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('without an ETag')
    })
})

describe('a project configuration, when others act first', () => {
    it('moves the ink to loading when the server holds something newer', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')

        server.draft = draftAt(2)
        await refetchDraft()
        expect(inked()).toEqual(['Load the latest configuration'])
        // Saving over the newer one would be refused as well.
        await type(editor(), '{}')
        expect(inked()).toEqual(['Load the latest configuration'])
    })

    it('moves the ink to loading when a press is refused as stale', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        server.draft = null

        await press('Publish')
        expect(inked()).toEqual(['Load the latest configuration'])
    })

    it('leaves Publish without ink after a check that found errors, until the text changes', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: false,
            errors: [{ code: 'CFG-204', severity: 'error', path: 'actions[ship]', message: 'Unknown' }],
            warnings: []
        }
        await render('/projects/web')

        await press('Check')
        expect(inked()).toEqual([])
        await type(editor(), '{}')
        expect(inked()).toEqual(['Save'])
    })

    it('takes the ink from an approval of a revision changed meanwhile', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(2), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')
        expect(inked()).toEqual(['Approve and publish'])
        // The one document that is cut short can be scrolled by keyboard, and has a name.
        const box = container.querySelector('section[aria-label="The document waiting for approval"]')
        expect(box?.getAttribute('tabindex')).toBe('0')

        server.draft = { ...draftAt(3), status: 'pending_approval', editors: ['u-author'] }
        await refetchDraft()
        expect(inked()).toEqual(['Load the latest configuration'])
    })

    it('shows the approval view when someone submits the draft, at the same version', async () => {
        server.draft = draftAt(3)
        await render('/projects/web')

        server.draft = { ...draftAt(3), status: 'pending_approval', editors: ['u-author'] }
        await refetchDraft()
        // Said, not swapped in: the editor shows what was read until the person asks for the latest.
        expect(container.textContent).toContain('The draft was sent for approval meanwhile')
        expect(editor()).not.toBeNull()
        await press('Load the latest configuration')
        expect(container.textContent).toContain('Waiting for approval')
        expect(editor()).toBeNull()
    })

    it('says the draft is gone when someone published it, and loads what is published', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        server.draft = null

        await press('Publish')
        expect(alert()).toContain('published or discarded by someone else')
        expect(alert()).not.toContain('PUT')
        await press('Load the latest configuration')
        expect(button('Start a draft')).toBeDefined()
    })

    it('says so when the draft goes away while editing', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.draft = null
        await refetchDraft()
        expect(container.textContent).toContain('The draft was published or discarded meanwhile')
    })

    it('keeps the saved text when an older fetch lands after the save', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": 2}')

        let release = () => {}
        server.holdDraftGet = new Promise((resolve) => {
            release = resolve
        })
        await act(async () => {
            void queries.invalidateQueries({ queryKey: ['draft'] })
        })
        await press('Save')
        await act(async () => release())
        await settle()

        expect(JSON.parse(editor().value)).toEqual({ v: 2 })
    })

    it('sends a renamed project back to the list instead of reloading it forever', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        server.gone = true

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(alert()).toContain('There is no project web')
        expect(button('Load the latest configuration')).toBeUndefined()
        expect(container.textContent).toContain('It may have been renamed by a publish')
    })

    it('says why a first draft cannot be started', async () => {
        server.projectsStatus = 500
        await render('/projects/web')
        expect(alert()).toContain('The project list could not be read')
    })

    it('says so when the project is not in the list', async () => {
        server.projects = []
        await render('/projects/web')
        expect(container.textContent).toContain("not in the organization's list")
    })

    it('matches a project id in any case', async () => {
        await render('/projects/P-1')
        await press('Start a draft')
        expect(sent('PUT', '/config/draft')[0]?.body).toMatchObject({
            document: { project: { slug: 'web' } }
        })
    })

    it('shows the findings of a refused approval, and an approval that still waits', async () => {
        server.draft = {
            ...draftAt(4),
            status: 'pending_approval',
            editors: ['u-author'],
            changeSummary: { added: 1, removed: 0, changed: 0, touchesProtected: true }
        }
        server.approve = {
            status: 422,
            body: {
                code: 'config.unacknowledged_warnings',
                detail: 'The configuration has warnings.',
                hint: 'Read them, then send acknowledgeWarnings: true.',
                warnings: [
                    { code: 'CFG-704', severity: 'warning', path: 'environments[qa]', message: 'Not used' }
                ]
            }
        }
        await render('/projects/web')

        await press('Approve and publish')
        expect(container.textContent).toContain('environments[qa]')
        // Said for someone at the dashboard, not to an API client.
        expect(alert()).toContain('tick the box')
        expect(alert()).not.toContain('acknowledgeWarnings')
        expect(container.querySelector('input[type="checkbox"]')).not.toBeNull()

        server.approve = 'pending'
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
        await press('Approve and publish')
        expect(container.textContent).toContain('A second approval is needed.')
    })

    it('lists the errors of a refused publish', async () => {
        server.draft = draftAt(1)
        server.publish = {
            status: 422,
            body: {
                code: 'config.invalid',
                detail: '1 error must be fixed before it can be published.',
                errors: [
                    {
                        code: 'CFG-204',
                        severity: 'error',
                        path: 'actions[ship].availability',
                        message: 'Unknown release type'
                    }
                ],
                warnings: []
            }
        }
        await render('/projects/web')

        await press('Publish')
        expect(container.textContent).toContain('actions[ship].availability')
        expect(container.textContent).not.toContain('No errors.')
    })

    it.each([
        ['weakened by nginx', (etag: string) => `W/${etag}`],
        ['suffixed by Apache', (etag: string) => `${etag.slice(0, -1)}-gzip"`]
    ])('sends back Grant’s own ETag when a proxy %s it', async (_, proxy) => {
        server.draft = draftAt(1)
        server.proxyEtag = proxy
        await render('/projects/web')

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(sent('PUT', '/config/draft')[0]?.ifMatch).toBe('"r-1.1"')
        expect(container.textContent).toContain('Saved.')
    })

    it('refuses an ETag a proxy made unrecognisable, and says to check the proxy', async () => {
        server.draft = draftAt(1)
        server.proxyEtag = () => '"5d41402abc4b2a76"'
        await render('/projects/web')

        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'A proxy changed Grant’s ETag'
        )
        // The draft could not be read, not found missing: starting another would fail or clash with it.
        expect(button('Start a draft')).toBeUndefined()
        expect(button('Edit in a draft')).toBeUndefined()
    })

    it('shows no findings made for text the editor has moved on from', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                { code: 'CFG-704', severity: 'warning', path: 'environments[qa]', message: 'Not used' }
            ]
        }
        await render('/projects/web')

        let release = () => {}
        server.holdCheck = new Promise((resolve) => {
            release = resolve
        })
        await act(async () => button('Check')?.click())
        await type(editor(), '{"v": 2}')
        await act(async () => release())
        await settle()
        expect(container.textContent).not.toContain('environments[qa]')
    })

    it('shows no findings made for an older version of the same text', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                { code: 'CFG-704', severity: 'warning', path: 'environments[qa]', message: 'Not used' }
            ]
        }
        await render('/projects/web')

        // The same text in a newer version of the draft: the version, not only the text, was checked.
        await press('Check')
        expect(container.textContent).toContain('environments[qa]')
        server.draft = draftAt(2, { v: 1 })
        await refetchDraft()
        await press('Load the latest configuration')
        expect(container.textContent).not.toContain('environments[qa]')
    })

    it('does not carry an acknowledgement over to a newer version of the draft', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                { code: 'CFG-704', severity: 'warning', path: 'environments[qa]', message: 'Not used' }
            ]
        }
        await render('/projects/web')
        await press('Check')
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())

        // Someone saves a version with other warnings, and the person loads it.
        server.draft = draftAt(2)
        await refetchDraft()
        await press('Load the latest configuration')
        await press('Publish')
        expect(sent('POST', '/config/publish')[0]?.body).toEqual({ acknowledgeWarnings: false })
    })

    it('sets edits aside before a new draft can start over them', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.draft = null
        await refetchDraft()
        expect(button('Start a draft')).toBeUndefined()

        await press('Load the latest configuration')
        expect(button('Start a draft')).toBeDefined()
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('keeps the page and its edits when checking who is signed in fails, or finds the session ended', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.me = 'down'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(alert()).toContain('Down.')
        expect(editor().value).toBe('{"v": "mine"}')

        server.me = 'ended'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(alert()).toContain('Your session ended')
        expect(editor().value).toBe('{"v": "mine"}')
    })

    it('says only that the draft is no longer open when a conflict comes without a version', async () => {
        server.draft = draftAt(1)
        server.once = {
            status: 412,
            body: { code: 'config.draft_conflict', detail: 'The draft you read is not open in this project.' }
        }
        await render('/projects/web')

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(alert()).toContain('The draft is no longer open, so nothing was done.')
        expect(alert()).not.toContain('published')
        expect(alert()).not.toContain('discarded')
    })

    it.each<[string, number | undefined, boolean, string[]]>([
        ['published', undefined, false, ['was published meanwhile, so nothing was done.']],
        ['discarded', undefined, false, ['was discarded meanwhile, so nothing was done.']],
        [
            'discarded',
            1,
            true,
            ['another has been opened since', 'your edits are kept', 'not only your last edit']
        ],
        ['discarded', 1, false, ['another has been opened since', 'Copy what you still want']],
        [
            'published',
            1,
            true,
            ['another has been opened since', 'what the published configuration still lacks']
        ]
    ])('says a draft was %s (another open: %s, edits: %s)', async (how, draftVersion, edited, said) => {
        server.draft = draftAt(1)
        server.once = {
            status: 412,
            body: { code: `config.draft_${how}`, detail: 'Not the draft you read.', draftVersion }
        }
        await render('/projects/web')
        if (edited) await type(editor(), '{"v": "mine"}')

        await press(edited ? 'Save' : 'Publish')

        for (const part of said) expect(alert()).toContain(part)
        expect(button('Load the latest configuration')).toBeDefined()
    })

    it('says the draft was discarded when saving finds it so, and keeps the edits', async () => {
        server.draft = draftAt(1)
        server.once = {
            status: 412,
            body: { code: 'config.draft_discarded', detail: 'The draft you read was discarded.' }
        }
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.draft = null
        await press('Save')
        expect(alert()).toContain('The draft was discarded meanwhile, so nothing was done.')
        expect(alert()).toContain('your edits are kept beside it to copy')
        expect(alert()).not.toContain('published')

        await press('Load the latest configuration')
        expect(button('Start a draft')).toBeDefined()
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('says someone else opened a draft when starting one finds it there', async () => {
        await render('/projects/web')
        server.draft = draftAt(1, { v: 'theirs' })

        await press('Start a draft')
        expect(alert()).toContain('Someone else opened a draft meanwhile')
        expect(alert()).not.toContain('your edits')
        await press('Load the latest configuration')
        expect(JSON.parse(editor().value)).toEqual({ v: 'theirs' })
    })

    it('tells whoever approves an invalid revision to send it back', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(2), status: 'pending_approval', editors: ['u-author'] }
        server.approve = {
            status: 422,
            body: {
                code: 'config.invalid',
                detail: '1 error must be fixed before it can be published.',
                errors: [{ code: 'CFG-204', severity: 'error', path: 'actions[ship]', message: 'Unknown' }],
                warnings: []
            }
        }
        await render('/projects/web')

        await press('Approve and publish')
        expect(alert()).toContain('It cannot be approved as it is.')
        expect(alert()).toContain('Send it back with what to change')
        expect(container.textContent).toContain('actions[ship]')
        expect(inked()).toEqual([])
    })

    it('says a write went through when the page cannot show its result', async () => {
        server.draft = draftAt(1)
        server.publish = 'pending'
        await render('/projects/web')

        server.stripEtag = true
        await press('Publish')
        const alerts = [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent)
        expect(alerts).toContainEqual(
            expect.stringContaining(
                'Sent for approval. Someone else approves it. The page could not show the result'
            )
        )
    })

    it('keeps set-aside edits while a step is on its way', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')
        server.draft = draftAt(2)
        await press('Save')
        await press('Load the latest configuration')

        let release = () => {}
        server.holdCheck = new Promise((resolve) => {
            release = resolve
        })
        await act(async () => button('Check')?.click())
        expect(button('Dismiss')?.disabled).toBe(true)
        await act(async () => release())
        await settle()
        expect(button('Dismiss')?.disabled).toBe(false)
    })

    it('starts a reason afresh for another revision', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(2), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')
        const reason = () =>
            [...container.querySelectorAll('textarea')].find((field) =>
                field.closest('label')?.textContent?.startsWith('What to change')
            ) as HTMLTextAreaElement

        await type(reason(), 'Name the channel')
        server.draft = { ...draftAt(4), status: 'pending_approval', editors: ['u-author'] }
        await refetchDraft()
        await press('Load the latest configuration')
        expect(reason().value).toBe('')
    })

    it('stops, and keeps what was written, when another tab switches the organization', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.working = 'o-2'
        await refetchDraft()
        expect(alert()).toContain('You now work in Beta, chosen in another tab')
        expect(alert()).toContain('this page for Acme stopped. Choose Acme again on')
        expect(button('Save')).toBeUndefined()
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('writes nothing once the session works in another organization', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')

        server.working = 'o-2'
        await press('Publish')
        expect(sent('POST', '/config/publish')[0]).toBeDefined()
        expect(server.published).toBeNull()
        expect(container.textContent).toContain('You now work in Beta')
    })

    it('says a lapsed session did nothing, and that the page stays', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": 2}')

        server.once = { status: 401, body: { code: 'auth.unauthenticated', detail: 'Sign in to continue.' } }
        server.me = 'ended'
        await press('Save')
        expect(container.textContent).toContain('Your session ended, so this was not done.')
        expect(container.textContent).toContain('Your session ended. Nothing here can be saved until you')
        expect(editor().value).toBe('{"v": 2}')
    })

    it('forgets that the project seemed gone once a later step finds it', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": 2}')

        server.gone = true
        await press('Save')
        expect(container.textContent).toContain('It may have been renamed by a publish')

        server.gone = false
        server.draft = draftAt(2)
        await press('Save')
        expect(container.textContent).not.toContain('It may have been renamed by a publish')
        expect(button('Load the latest configuration')).toBeDefined()
    })

    it('promises to keep edits only when there are some', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')

        server.draft = draftAt(2)
        await press('Publish')
        expect(alert()).toContain('Someone else changed the draft')
        expect(alert()).not.toContain('your edits')
    })

    it('says a newer version landed while the latest was loading', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')
        server.draft = draftAt(2, { v: 'two' })
        await refetchDraft()

        let release = () => {}
        server.holdDraftGet = new Promise((resolve) => {
            release = resolve
        })
        await press('Load the latest configuration')
        server.draft = draftAt(3, { v: 'three' })
        await refetchDraft()
        await act(async () => release())
        await settle()

        expect(JSON.parse(editor().value)).toEqual({ v: 'two' })
        expect(container.textContent).toContain('Someone saved a newer version of the draft')
    })

    it('says a save was stored when its answer has no ETag to go on from', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": 2}')

        server.stripEtag = true
        await press('Save')
        const alerts = [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent)
        expect(alerts).toContainEqual(expect.stringContaining('Saved. Grant answered without an ETag'))
    })

    it('asks before leaving edits behind, and not otherwise', async () => {
        const answers: boolean[] = []
        Object.defineProperty(window, 'confirm', {
            value: () => answers.shift(),
            configurable: true,
            writable: true
        })
        onTestFinished(() => {
            Reflect.deleteProperty(window, 'confirm')
        })
        server.draft = draftAt(1)
        const router = await render('/projects/web')
        const leave = async () => {
            await act(async () =>
                (container.querySelector('a[href="/projects"]') as HTMLAnchorElement).click()
            )
            await settle()
        }

        await type(editor(), '{"v": 2}')
        answers.push(false)
        await leave()
        expect(router.state.location.pathname).toBe('/projects/web')
        expect(editor().value).toBe('{"v": 2}')

        answers.push(true)
        await leave()
        expect(router.state.location.pathname).toBe('/projects')
        expect(answers).toEqual([])
    })

    it('leaves a page with nothing unsaved without asking', async () => {
        Object.defineProperty(window, 'confirm', {
            value: () => {
                throw new Error('asked')
            },
            configurable: true,
            writable: true
        })
        onTestFinished(() => {
            Reflect.deleteProperty(window, 'confirm')
        })
        server.draft = draftAt(1)
        const router = await render('/projects/web')

        await act(async () => (container.querySelector('a[href="/projects"]') as HTMLAnchorElement).click())
        await settle()
        expect(router.state.location.pathname).toBe('/projects')
    })

    it('keeps the page when the session comes back working in no organization', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.working = null
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(container.textContent).toContain('This session works in no organization now')
        expect(container.textContent).toContain('this page for Acme stopped. Choose Acme on')
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('says so when the person was removed from the organization', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')

        server.memberOf = ['o-2']
        server.working = 'o-2'
        await refetchDraft()
        expect(container.textContent).toContain('You are no longer a member of Acme')
        expect(container.textContent).not.toContain('chosen in another tab')
    })

    it('acts on the version shown, not on one fetched in the background', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(4), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')

        server.draft = { ...draftAt(6, { v: 'changed' }), status: 'pending_approval', editors: ['u-author'] }
        await refetchDraft()
        expect(container.textContent).toContain('The revision waiting for approval was changed meanwhile')
        await press('Approve and publish')
        expect(sent('POST', '/approve')[0]?.ifMatch).toBe('"r-1.4"')
        expect(server.published).toBeNull()
    })

    it('does not offer a new draft while the one just started cannot be read', async () => {
        await render('/projects/web')

        server.stripEtag = true
        await press('Start a draft')
        expect(container.textContent).toContain('The draft was started. Grant answered without an ETag')
        expect(button('Start a draft')).toBeUndefined()
    })

    it('keeps edits in view when the role stops allowing changes', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.permissions = []
        await act(async () => {
            await queries.refetchQueries()
        })
        await settle()
        expect(editor()).toBeNull()
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('saves without asking who is signed in, so a failing check of that does not stop it', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        const asked = sent('GET', '/api/v1/me').length

        server.me = 'down'
        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(container.textContent).toContain('Saved.')
        expect(sent('GET', '/api/v1/me')).toHaveLength(asked)
    })

    it('says the starter’s warnings are expected', async () => {
        await render('/projects/web')
        expect(container.textContent).toContain('both are expected until you add them')
    })

    it('stops, rather than loading forever, when the organization switched to allows more', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-10T10:00:00.000Z',
            document: {}
        }
        await render('/projects/web')

        server.working = 'o-2'
        server.permissions = ['project.create', 'project.configure', 'project.publish']
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(container.textContent).toContain('You now work in Beta')
        expect(container.textContent).not.toContain('Loading…')
    })

    it('fills the editor from a read made for this visit, not from an earlier one', async () => {
        server.draft = draftAt(1)
        const router = await render('/projects/web')

        await act(async () => router.navigate({ to: '/projects' }))
        await settle()
        server.draft = draftAt(2, { v: 'two' })
        await act(async () => router.navigate({ to: '/projects/$project', params: { project: 'web' } }))
        await settle()

        expect(JSON.parse(editor().value)).toEqual({ v: 'two' })
        expect(container.textContent).not.toContain('Someone saved a newer version')
    })

    it('starts a draft from what is published now, not from what an earlier visit read', async () => {
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-10T10:00:00.000Z',
            document: { v: 0 }
        }
        const router = await render('/projects/web')

        await act(async () => router.navigate({ to: '/projects' }))
        await settle()
        server.published = {
            revisionId: 'r-9',
            number: 2,
            publishedAt: '2026-12-10T11:00:00.000Z',
            document: { v: 9 }
        }
        let release = () => {}
        server.holdConfigGet = new Promise((resolve) => {
            release = resolve
        })
        await act(async () => router.navigate({ to: '/projects/$project', params: { project: 'web' } }))
        await settle()
        expect(button('Edit in a draft')).toBeUndefined()

        await act(async () => release())
        await settle()
        await press('Edit in a draft')
        expect(sent('PUT', '/config/draft')[0]?.body).toEqual({ document: { v: 9 }, baseRevisionId: 'r-9' })
    })

    it('keeps working in the organization it opened in when its URL changes', async () => {
        server.draft = draftAt(1)
        server.renamedTo = 'shop'
        const router = await render('/projects/web')

        server.working = 'o-2'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        await act(async () => router.navigate({ to: '/projects/$project', params: { project: 'shop' } }))
        await settle()
        expect(container.textContent).toContain('this page for Acme stopped')
        expect(editor()).toBeNull()
    })

    it('asks again who is signed in when the role no longer allows an action', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.once = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'Your role in this organization cannot change it.' }
        }
        server.permissions = []
        await press('Save')
        expect(editor()).toBeNull()
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('says how to go on when a write was refused for another organization', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": 2}')

        server.working = 'o-2'
        server.me = 'down'
        await press('Save')
        expect(container.textContent).toContain('so nothing was done.')
        expect(container.textContent).toContain('Choose that organization again on the Organizations page')
    })

    it('keeps a discarded draft until it is dismissed or the person agrees to leave', async () => {
        const answers = [true, false]
        Object.defineProperty(window, 'confirm', {
            value: () => answers.shift(),
            configurable: true,
            writable: true
        })
        onTestFinished(() => {
            Reflect.deleteProperty(window, 'confirm')
        })
        server.draft = draftAt(1)
        const router = await render('/projects/web')

        await press('Discard')
        await act(async () => (container.querySelector('a[href="/projects"]') as HTMLAnchorElement).click())
        await settle()
        expect(router.state.location.pathname).toBe('/projects/web')
        expect(answers).toEqual([])
    })

    it('keeps every discarded draft until each is dismissed', async () => {
        Object.defineProperty(window, 'confirm', { value: () => true, configurable: true, writable: true })
        onTestFinished(() => {
            Reflect.deleteProperty(window, 'confirm')
        })
        server.draft = draftAt(1, { v: 'first' })
        await render('/projects/web')
        await press('Discard')
        await press('Start a draft')
        await type(editor(), '{"v": "second"}')
        await press('Save')
        await press('Discard')

        const discardedTexts = () =>
            [...container.querySelectorAll('textarea[aria-label="The discarded draft"]')].map((field) =>
                JSON.parse((field as HTMLTextAreaElement).value)
            )
        expect(discardedTexts()).toEqual([{ v: 'first' }, { v: 'second' }])

        let release = () => {}
        server.holdCheck = new Promise((resolve) => {
            release = resolve
        })
        await press('Start a draft')
        await act(async () => button('Check')?.click())
        expect(button('Dismiss')?.disabled).toBe(true)
        await act(async () => release())
        await settle()
        await press('Dismiss')
        expect(discardedTexts()).toEqual([{ v: 'second' }])
    })

    it('stops when the approver’s check is refused for another organization', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(2), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')

        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['check'] })
        })
        await settle()
        expect(container.textContent).toContain('You now work in Beta')
    })

    it('stops when the read after a write is refused for another organization', async () => {
        server.draft = draftAt(1)
        server.publish = 'pending'
        server.afterPublish = () => {
            server.working = 'o-2'
        }
        await render('/projects/web')

        await press('Publish')
        expect(container.textContent).toContain('Sent for approval.')
        expect(container.textContent).toContain('You now work in Beta')
    })

    it('says a revision waiting for approval was sent back or withdrawn', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(2), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')

        server.draft = draftAt(3)
        await refetchDraft()
        expect(container.textContent).toContain('was sent back or withdrawn meanwhile')
    })

    it('stops when someone else signs in, keeping what was written', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.userId = 'u-other'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(container.textContent).toContain(
            'u-other@acme.test signed in since this page opened for u-owner@acme.test, so it stopped.'
        )
        expect(editor()).toBeNull()
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('tries a failed read again, as the dashboard does, but not a refusal', async () => {
        server.configFailures = 1
        server.published = {
            revisionId: 'r-0',
            number: 3,
            publishedAt: '2026-12-10T10:00:00.000Z',
            document: {}
        }
        await render('/projects/web')
        expect(container.textContent).toContain('Published revision 3')

        server.working = 'o-2'
        const before = sent('GET', '/config/draft').length
        await refetchDraft()
        expect(sent('GET', '/config/draft')).toHaveLength(before + 1)
    })

    it('keeps every set of edits set aside, until each is dismissed', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        const keptAside = () =>
            [...container.querySelectorAll('textarea[aria-label="Your edits, not saved"]')].map(
                (field) => (field as HTMLTextAreaElement).value
            )

        for (const [version, edits] of [
            [2, '{"v": "first"}'],
            [3, '{"v": "second"}']
        ] as const) {
            server.draft = draftAt(version, { v: 'theirs' })
            await type(editor(), edits)
            await press('Save')
            await press('Load the latest configuration')
        }
        expect(keptAside()).toEqual(['{"v": "first"}', '{"v": "second"}'])

        await press('Dismiss')
        expect(keptAside()).toEqual(['{"v": "second"}'])
    })

    it('offers the latest when a revision is not found but the project is', async () => {
        server.draft = draftAt(1)
        server.once = { status: 404, body: { code: 'not_found', detail: 'There is no revision r-1.' } }
        await render('/projects/web')

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(button('Load the latest configuration')).toBeDefined()
        expect(container.textContent).not.toContain('It may have been renamed by a publish')
    })

    it('does not offer to load again what a rebase needs, but says what to do', async () => {
        server.draft = draftAt(1)
        server.once = {
            status: 409,
            body: { code: 'config.rebase_required', detail: 'Send baseRevisionId again.' }
        }
        await render('/projects/web')

        await press('Publish')
        expect(alert()).toContain('start a new one from what is published')
        expect(alert()).not.toContain('baseRevisionId')
        expect(button('Load the latest configuration')).toBeUndefined()
    })

    it('starts again from what someone published meanwhile', async () => {
        await render('/projects/web')

        server.published = {
            revisionId: 'r-9',
            number: 1,
            publishedAt: '2026-12-10T10:00:00.000Z',
            document: { v: 'theirs' }
        }
        server.once = { status: 409, body: { code: 'config.rebase_required', detail: 'Rebase.' } }
        await press('Start a draft')
        expect(alert()).toContain('Someone published a configuration meanwhile')
        expect(alert()).not.toContain('discard this draft')

        await press('Edit in a draft')
        expect(sent('PUT', '/config/draft')[1]?.body).toEqual({
            document: { v: 'theirs' },
            baseRevisionId: 'r-9'
        })
    })

    it('keeps the edits set aside when a publish renames the project', async () => {
        // Moving them to the new URL, and clearing them from its history entry, is not leaving them.
        Object.defineProperty(window, 'confirm', {
            value: () => {
                throw new Error('asked')
            },
            configurable: true,
            writable: true
        })
        onTestFinished(() => {
            Reflect.deleteProperty(window, 'confirm')
        })
        server.draft = draftAt(1)
        server.renamedTo = 'shop'
        const router = await render('/projects/web')

        await type(editor(), '{"v": "mine"}')
        server.draft = draftAt(2, { project: { slug: 'shop', name: 'Shop' } })
        await press('Save')
        await press('Load the latest configuration')
        await press('Publish')

        expect(router.state.location.pathname).toBe('/projects/shop')
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                ?.value
        ).toBe('{"v": "mine"}')
        expect(router.state.location.state.kept).toBeUndefined()
    })

    it('sets nothing aside when the latest could not be loaded', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')

        await type(editor(), '{"v": "mine"}')
        server.draft = draftAt(2)
        await press('Save')
        server.stripEtag = true
        await press('Load the latest configuration')

        expect(alert()).toContain('without an ETag')
        expect(editor().value).toBe('{"v": "mine"}')
        expect(container.querySelector('textarea[aria-label="Your edits, not saved"]')).toBeNull()
    })

    it('keeps a reason to what the server stores, and counts it', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(2), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')

        const reason = [...container.querySelectorAll('textarea')].find((field) =>
            field.closest('label')?.textContent?.startsWith('What to change')
        ) as HTMLTextAreaElement
        expect(reason.maxLength).toBe(2000)
        await type(reason, 'Name the channel')
        expect(container.textContent).toContain('16 of 2,000 characters')
    })
})
