// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The builder's draft room and its bar (04 §3) against a scripted server.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import {
    draftAt,
    press,
    refetchDraft,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const named = (name: string) => ({ ...starter, project: { slug: 'web', name } })
const publish = () => {
    server.published = {
        revisionId: 'r-0',
        number: 1,
        publishedAt: '2026-12-01T10:00:00.000Z',
        document: starter
    }
}
const open = () => render('/projects/web/configure/probe')
const field = () => document.querySelector('input[aria-label="Project name"]') as HTMLInputElement
/** What the room says above the page: the bar, and the notes under it. */
const bar = () => document.querySelector('main')?.textContent ?? ''
const down = { status: 503, body: { code: 'unavailable', detail: 'The server is down.' } }
/** What the person answers when the page asks. */
const confirms = (answer: boolean) => {
    const asked = vi.fn(() => answer)
    vi.stubGlobal('confirm', asked)
    return asked
}
/** Longer than typing takes to count as stopped. */
const stopTyping = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
    await settle()
}

describe('the draft room', () => {
    it('saves what is typed by itself, over what is published, and says so', async () => {
        publish()
        await open()
        expect(bar()).toBe('')

        await type(field(), 'Web app')
        expect(bar()).toContain('Saving…')
        expect(sent('PUT', '/draft')).toEqual([])

        await stopTyping()
        expect(sent('PUT', '/draft').map((request) => request.body)).toEqual([
            { document: named('Web app'), baseRevisionId: 'r-0' }
        ])
        expect(bar()).toContain('Draft of revision 2')
        expect(bar()).toMatch(/1 unpublished change, saved at \d/)
    })

    it('keeps a change that could not be saved, says so, and saves it on Retry', async () => {
        publish()
        await open()
        server.once = down

        await type(field(), 'Web app')
        await stopTyping()
        expect(bar()).toContain('Couldn’t save: The server is down. Retrying…')
        expect(field().value).toBe('Web app')

        await press('Retry')
        expect(server.draft?.document).toEqual(named('Web app'))
        expect(bar()).not.toContain('Couldn’t save')
    })

    it('says what it replaced of someone else’s, and takes it back', async () => {
        publish()
        server.draft = draftAt(1, named('Ours'))
        await open()
        server.draft = draftAt(2, named('Theirs'))

        await type(field(), 'Mine')
        await stopTyping()
        expect(server.draft?.document).toEqual(named('Mine'))
        expect(bar()).toContain('Someone else changed project.name too. Yours was kept.')

        await press('Use theirs')
        expect(server.draft?.document).toEqual(named('Theirs'))
        expect(field().value).toBe('Theirs')
        expect(bar()).not.toContain('Someone else')
    })

    it('takes a newer draft read in the background', async () => {
        publish()
        server.draft = draftAt(1, named('Ours'))
        await open()
        server.draft = draftAt(2, named('Theirs'))

        await refetchDraft()

        expect(field().value).toBe('Theirs')
    })

    it('changes nothing while the draft waits for approval', async () => {
        publish()
        server.draft = { ...draftAt(1, named('Ours')), status: 'pending_approval' }
        await open()

        expect(field().disabled).toBe(true)
        expect(bar()).toContain('Waiting for approval')
        expect(document.querySelector('.draftbar a')?.getAttribute('href')).toBe('/projects/web')
    })

    it('is for reading only without the role to change it', async () => {
        publish()
        server.permissions = []
        await open()

        expect(field().disabled).toBe(true)
        expect(field().value).toBe('Web')
        expect(bar()).toContain('View only')
        expect(sent('GET', '/draft')).toEqual([])
    })

    it('says there is nothing to read where nothing is published and the role cannot write it', async () => {
        server.permissions = []
        await open()

        expect(document.body.textContent).toContain('Nothing is published for this project yet')
    })

    it('does not let go of a change that is not saved without asking', async () => {
        publish()
        const router = await open()
        const asked = confirms(false)
        server.once = down
        await type(field(), 'Web app')
        await stopTyping()
        server.once = down

        await waitInAct(() => void router.navigate({ to: '/' }))
        await settle()

        expect(asked).toHaveBeenCalledWith('Leave this page? Changes not saved yet are lost.')
        expect(field().value).toBe('Web app')
    })

    it('saves what was just typed before it lets the page go', async () => {
        publish()
        const router = await open()
        const asked = confirms(false)
        await type(field(), 'Web app')

        await waitInAct(() => void router.navigate({ to: '/' }))
        await settle()

        expect(asked).not.toHaveBeenCalled()
        expect(server.draft?.document).toEqual(named('Web app'))
        expect(document.body.textContent).toContain('Overview')
    })

    it('tells what the browser found from what the server found', async () => {
        publish()
        server.draft = draftAt(1, { ...starter, environments: 'none' })
        await open()
        expect(bar()).toContain('to fix, found in this browser')
        expect(sent('POST', '/validate')).toEqual([])

        server.check = {
            valid: false,
            errors: [{ code: 'CFG-305', severity: 'error', path: 'x', pointer: ['x'], message: 'No.' }],
            warnings: []
        }
        await press('Check')

        expect(bar()).toContain('Server check: 1 to fix')
        expect(sent('POST', '/validate')).toMatchObject([{ body: {}, ifMatch: '"r-1.1"' }])
    })

    it('has the server check before review, and shows what it found where the draft is published', async () => {
        publish()
        const router = await open()
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                { code: 'CFG-711', severity: 'warning', path: 'x', pointer: ['x'], message: 'Nowhere to go.' }
            ]
        }
        await type(field(), 'Web app')

        await press('Review and publish')

        expect(router.state.location.pathname).toBe('/projects/web')
        expect(document.body.textContent).toContain('The server checked this draft before review.')
        expect(document.body.textContent).toContain('Nowhere to go.')
    })

    it('discards the draft for everyone, and shows what is published', async () => {
        publish()
        server.draft = draftAt(1, named('Theirs'))
        await open()
        const asked = confirms(true)

        await press('Discard')

        expect(asked).toHaveBeenCalledWith('Discard the draft, with everyone’s edits in it?')
        expect(sent('DELETE', '/draft')).toMatchObject([{ ifMatch: '"r-1.1"' }])
        expect(field().value).toBe('Web')
        expect(bar()).toBe('')
    })
})

describe('the draft room in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says an empty room in Thai', async () => {
        await chooseLocale('th')
        server.permissions = []
        await open()

        expect(bar()).toContain('ยังไม่มีอะไร Publish สำหรับโปรเจกต์นี้')
    })

    it('says a view-only bar in Thai', async () => {
        await chooseLocale('th')
        publish()
        server.permissions = []
        await open()

        expect(bar()).toContain('ดูเท่านั้น')
    })

    it('says a refusal in Thai, and switches while something is typed', async () => {
        await chooseLocale('th')
        publish()
        await open()
        server.once = down
        await type(field(), 'เว็บแอป')
        await stopTyping()
        expect(bar()).toContain('บันทึกไม่ได้: The server is down.')
        expect(bar()).toContain('ลองอีกครั้ง')

        await chooseLocale('en', false)
        expect(bar()).toContain('Couldn’t save: The server is down.')
        await chooseLocale('th')
        expect(bar()).toContain('บันทึกไม่ได้: The server is down.')
        expect(field().value).toBe('เว็บแอป')
    })
})
