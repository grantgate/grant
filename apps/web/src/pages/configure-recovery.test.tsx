// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The builder's draft room when something happened elsewhere: nobody's work is lost, and nothing sticks.
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { keyOf, valueAt } from '../draft-document.ts'
import { PROJECT_ACCESS } from '../project-access.ts'
import {
    builder,
    button,
    draftAt,
    press,
    queries,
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
const publish = (name = 'Web', revisionId = 'r-0') => {
    server.published = {
        revisionId,
        number: 1,
        publishedAt: '2026-12-01T10:00:00.000Z',
        document: named(name)
    }
}
const open = () => render('/projects/web/configure/probe')
const field = () => document.querySelector('input[aria-label="Project name"]') as HTMLInputElement
const page = () => document.querySelector('main')?.textContent ?? ''
const alerts = () =>
    [...document.querySelectorAll('[role="alert"]')].map((each) => each.textContent).join(' ')
const confirms = (answer = true) => vi.stubGlobal('confirm', () => answer)
const stopTyping = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
    await settle()
}
/** Reads the person's roles and what is published again, as a focus on the window would. */
const readAgain = async (key: string) => {
    await waitInAct(async () => void queries.invalidateQueries({ queryKey: [key] }))
    await settle()
}
const held = () => {
    let release = () => {}
    const promise = new Promise<void>((resolve) => {
        release = resolve
    })
    return { promise, release }
}
const release = async (each: { release: () => void }) => {
    await waitInAct(async () => each.release())
    await settle()
}

describe('discarding', () => {
    it('saves nothing first: a draft someone opened meanwhile is not the one to delete', async () => {
        publish()
        confirms()
        await open()
        server.draft = draftAt(1, named('Theirs'))

        await type(field(), 'Mine')
        await press('Discard')

        expect(sent('PUT', '/draft')).toEqual([])
        expect(sent('DELETE', '/draft')).toEqual([])
        expect(server.draft?.document).toEqual(named('Theirs'))
        expect(field().value).toBe('Theirs')
    })

    it('deletes the version on the screen, so that a newer one is read and not deleted', async () => {
        publish()
        confirms()
        server.draft = draftAt(1, named('Ours'))
        await open()
        server.draft = draftAt(2, { ...named('Ours'), releaseTypes: [] })

        await type(field(), 'Mine')
        await press('Discard')

        expect(sent('DELETE', '/draft').map((request) => request.ifMatch)).toEqual(['"r-1.1"'])
        expect(server.draft?.document).toEqual({ ...named('Mine'), releaseTypes: [] })
        expect(alerts()).toContain('Someone else changed the draft since you loaded it, so nothing was done.')
    })

    it('throws away a save of our own that was on its way, with the rest', async () => {
        publish()
        confirms()
        server.draft = draftAt(1, named('Ours'))
        await open()
        const answer = held()
        server.holdSave = answer.promise

        await type(field(), 'Mine')
        await stopTyping()
        await press('Discard')
        expect(field().disabled).toBe(true)
        await release(answer)

        expect(sent('DELETE', '/draft').map((request) => request.ifMatch)).toEqual(['"r-1.2"'])
        expect(server.draft).toBeNull()
        expect(field().value).toBe('Web')
    })

    it('takes a draft discarded elsewhere as done', async () => {
        publish()
        confirms()
        server.draft = draftAt(1, named('Theirs'))
        await open()
        server.draft = null

        await press('Discard')

        expect(alerts()).toBe('')
        expect(field().value).toBe('Web')
        expect(button('Discard')).toBeUndefined()
    })
})

describe('a role that changes while the page is open', () => {
    it('keeps what was typed in view when the role to change it is taken away', async () => {
        await open()
        server.permissions = []
        server.once = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'Your role does not allow it.' }
        }

        await type(field(), 'Mine')
        await stopTyping()

        expect(field().value).toBe('Mine')
        expect(page()).toContain('View only')
        expect(page()).toContain('What was changed here has not been saved.')
    })

    it('starts from the starter once someone who only looked may write the first draft', async () => {
        server.permissions = []
        await open()
        expect(page()).toContain('Nothing is published for this project yet')

        server.permissions = ['project.configure']
        await readAgain(PROJECT_ACCESS)
        await type(field(), 'Mine')
        await stopTyping()

        expect(server.draft?.document).toEqual(named('Mine'))
    })

    it('shows someone who may only look what has been published since', async () => {
        publish()
        server.permissions = []
        await open()
        publish('Newer', 'r-5')

        await readAgain('config')

        expect(field().value).toBe('Newer')
        expect(sent('GET', '/draft')).toEqual([])
    })
})

describe('a draft that moved', () => {
    it('says that changes not saved are not in what waits for approval, and drops them when asked', async () => {
        publish()
        server.draft = draftAt(1, named('Ours'))
        await open()
        await type(field(), 'Mine')
        server.draft = { ...draftAt(1, named('Ours')), status: 'pending_approval' }
        await stopTyping()

        expect(page()).toContain('is not saved, and is not in the revision waiting')
        await press('Drop my changes')

        expect(field().value).toBe('Ours')
        expect(page()).not.toContain('is not saved')
        expect(page()).toContain('Waiting for approval')
    })

    it('is read and checked once more when the check finds it changed', async () => {
        publish()
        server.draft = draftAt(1, named('Ours'))
        await open()
        server.draft = draftAt(2, named('Theirs'))

        await press('Check')

        expect(sent('POST', '/validate').map((request) => request.ifMatch)).toEqual(['"r-1.1"', '"r-1.2"'])
        expect(field().value).toBe('Theirs')
        expect(page()).toContain('Server check: no problems.')
        expect(alerts()).toBe('')
    })

    it('says once that it was discarded, with nothing left to check or discard', async () => {
        publish()
        server.draft = draftAt(1, named('Theirs'))
        await open()
        server.draft = null

        await press('Check')

        expect(alerts()).toContain('discarded')
        expect(field().value).toBe('Web')
        expect(page()).not.toContain('Draft of revision')
        expect(button('Discard')?.disabled).toBe(true)
        expect(button('Check')?.disabled).toBe(true)
    })

    it('drops an error once another version is there', async () => {
        publish()
        server.draft = draftAt(1, named('Ours'))
        await open()
        server.once = { status: 503, body: { code: 'unavailable', detail: 'The check is down.' } }
        await press('Check')
        expect(alerts()).toContain('The check is down.')

        server.draft = draftAt(2, named('Theirs'))
        await refetchDraft()

        expect(alerts()).not.toContain('The check is down.')
    })

    it('takes nothing typed while it is checked for review, which the findings would not be of', async () => {
        publish()
        const router = await open()
        await type(field(), 'Mine')
        const answer = held()
        server.holdCheck = answer.promise

        await press('Review and publish')
        expect(field().disabled).toBe(true)
        await release(answer)

        expect(router.state.location.pathname).toBe('/projects/web')
    })
})

describe('the room', () => {
    const down = {
        status: 503,
        body: { code: 'unavailable', detail: 'The server is down.', hint: 'Try in a minute.' }
    }

    it('shows that it is loading while the roles are read', async () => {
        publish()
        const answer = held()
        server.holdAccessGet = answer.promise

        await open()

        expect(page()).toContain('Loading…')
        await release(answer)
    })

    it('says what to do about a failed save and a check that could not be had', async () => {
        publish()
        server.draft = draftAt(1, named('Ours'))
        const router = await open()
        server.once = down
        await type(field(), 'Mine')
        await stopTyping()
        expect(page()).toContain('Couldn’t save: The server is down. Try in a minute.')

        await press('Retry')
        server.once = down
        await press('Review and publish')

        expect(router.state.location.pathname).toBe('/projects/web')
        expect(page()).toContain('could not check the draft just now: The server is down. Try in a minute.')
    })

    it('does not ask before a move to another of its own addresses', async () => {
        publish()
        const router = await open()
        const asked = vi.fn(() => false)
        vi.stubGlobal('confirm', asked)
        server.once = down
        await type(field(), 'Mine')
        await stopTyping()

        await waitInAct(
            () =>
                void router.navigate({
                    to: '/projects/$project/configure',
                    params: { project: 'web' }
                } as never)
        )
        await settle()

        expect(asked).not.toHaveBeenCalled()
        expect(router.state.location.pathname).toBe('/projects/web/configure/actions')
    })

    it('does not name a first draft after an address that is no project in the list', async () => {
        server.projects = []

        await open()

        // Once, and whole.
        expect(page().split('This project is not in')).toHaveLength(2)
        expect(page()).toContain(
            "This project is not in the organization's list, so a first draft cannot be named after it. Open it from Projects."
        )
        expect(field()).toBeNull()
    })
})

describe('a draft changed by others while the page is open', () => {
    it('takes nothing typed while it discards, which would be thrown away unsaid', async () => {
        publish()
        server.draft = draftAt(1, named('Theirs'))
        await open()
        confirms(true)
        let release = () => {}
        server.holdDiscard = new Promise<void>((resolve) => {
            release = resolve
        })

        await press('Discard')
        expect(field().disabled).toBe(true)

        await waitInAct(async () => release())
        await settle()
        expect(field().disabled).toBe(false)
        expect(field().value).toBe('Web')
    })

    it('says when the role stopped allowing the change, and keeps it', async () => {
        publish()
        await open()
        server.once = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'Your role does not allow it.' }
        }

        await type(field(), 'Web app')
        await stopTyping()
        expect(page()).toContain('Your role no longer allows changing this configuration')
        expect(field().value).toBe('Web app')

        await press('Retry')
        expect(server.draft?.document).toEqual(named('Web app'))
    })

    it('keeps what was typed when the draft is discarded elsewhere, and can open another with it', async () => {
        publish()
        server.draft = draftAt(1, named('Ours'))
        await open()
        server.draft = null

        await type(field(), 'Mine')
        await stopTyping()
        expect(page()).toContain('Someone discarded the draft. Your changes are still here.')
        expect(field().value).toBe('Mine')

        await press('Save them in a new draft')
        expect(server.draft).toMatchObject({ draftVersion: 1, document: named('Mine') })
        expect(button('Save them in a new draft')).toBeUndefined()
    })

    it('keeps what was published since the discarded draft was made', async () => {
        publish()
        server.revisions = [{ ...server.published, status: 'superseded' } as never]
        await open()
        await type(field(), 'Mine')
        await stopTyping()
        const staging = { id: 'staging', name: 'Staging', color: 'blue' }
        const since = { ...starter, environments: [...starter.environments, staging] }
        server.draft = null
        server.published = { revisionId: 'r-5', number: 2, publishedAt: '2026-12-02', document: since }

        await type(field(), 'Mine too')
        await stopTyping()
        await press('Save them in a new draft')

        expect(sent('GET', '/revisions/r-0')).toHaveLength(1)
        expect(server.draft).toMatchObject({
            baseRevisionId: 'r-5',
            document: { ...since, project: { slug: 'web', name: 'Mine too' } }
        })
    })

    it('offers what was typed into an item that is back, and says why it cannot be taken', async () => {
        publish()
        server.draft = draftAt(1, starter)
        await open()
        const [production] = valueAt(builder.current?.document, ['environments']) as object[]
        const name = ['environments', { key: keyOf(production) as string }, 'name']
        server.draft = draftAt(2, { ...starter, environments: [] })
        await refetchDraft()
        await waitInAct(async () => void builder.current?.edit(name, 'Live'))
        server.draft = draftAt(3, starter)
        await refetchDraft()
        expect(page()).toContain('The item is back, without what you had typed into environments')

        server.draft = draftAt(4, { ...starter, environments: [] })
        await refetchDraft()
        await press('Use what I typed')

        expect(page()).toContain('Someone else removed this item.')
        expect(button('Use what I typed')).toBeDefined()
    })
})
