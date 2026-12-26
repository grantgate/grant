// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Archiving and restoring a project from the dashboard.

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import {
    alert,
    button,
    container,
    draftAt,
    editor,
    press,
    queries,
    render,
    scriptedPages,
    sent,
    server,
    settle
} from './project-pages.fixtures.tsx'

scriptedPages()

const published = {
    revisionId: 'r-1',
    number: 1,
    publishedAt: '2026-12-10T08:00:00.000Z',
    document: { schemaVersion: 1, project: { slug: 'web', name: 'Web' } }
}

const SAYS = 'This project is archived: it takes no new releases and starts no runs.'

const note = () => [...container.querySelectorAll('p')].find((element) => element.textContent === SAYS)
const patches = () => sent('PATCH', '/api/v1/projects/p-1')
const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent ?? '')

/** As another person's change, or a rename, reaches this page: on the next read of the projects. */
async function readProjectsAgain() {
    await act(async () => {
        await queries.invalidateQueries({ queryKey: ['projects'] })
    })
    await settle()
}

/** Project web is renamed, and another takes its address. */
function moveTheAddress(archived: boolean) {
    server.projects = [
        { id: 'p-1', slug: 'web-old', name: 'Web', archived },
        { id: 'p-2', slug: 'web', name: 'Other', archived }
    ]
}
const listed = () =>
    server.requests.filter(({ method, url }) => method === 'GET' && /^\/api\/v1\/projects(\?|$)/.test(url))

async function open(path: string, archived: boolean) {
    server.published = published
    server.projects = [{ id: 'p-1', slug: 'web', name: 'Web', archived }]
    await render(path)
    await settle()
}

const forbidden = {
    status: 403,
    body: {
        code: 'auth.forbidden',
        detail: 'Your roles cannot change it.',
        hint: 'Ask a project admin for the builder role.'
    }
}

describe('the note of an archived project', () => {
    it.each(['/projects/web/releases', '/projects/web', '/projects/web/export'])(
        'is on each of its pages: %s',
        async (path) => {
            await open(path, true)

            expect(note()).toBeDefined()
            expect(button('Restore project')).toBeDefined()
        }
    )

    it('is not on a project in use', async () => {
        await open('/projects/web/releases', false)

        expect(note()).toBeUndefined()
        expect(button('Restore project')).toBeUndefined()
    })

    it('restores it, says so where the focus goes, and reads the projects again', async () => {
        await open('/projects/web/releases', true)
        const read = listed().length

        await press('Restore project')

        expect(patches().map(({ body }) => body)).toEqual([{ archived: false }])
        expect(listed().length).toBeGreaterThan(read)
        expect(note()).toBeUndefined()
        expect(document.activeElement?.textContent).toBe('The project is restored.')
    })

    it('offers no button to who may not, and says who can', async () => {
        server.permissions = []
        await open('/projects/web/releases', true)

        expect(button('Restore project')).toBeUndefined()
        expect(container.textContent).toContain(
            'A builder or project admin of this project, or an owner or admin of the organization, can restore it.'
        )
        expect(container.textContent).not.toContain('PATCH')
    })

    it('offers it to who configures the project by a role in it alone', async () => {
        server.permissions = []
        server.projectPermissions = ['project.configure']
        await open('/projects/web/releases', true)

        expect(button('Restore project')).toBeDefined()
    })

    it('shows a refusal with what to do, and stays', async () => {
        await open('/projects/web/releases', true)
        server.archiveProblem = forbidden
        await press('Restore project')

        expect(alert()).toContain('Your roles cannot change it.')
        expect(alert()).toContain('Ask a project admin for the builder role.')
        expect(note()).toBeDefined()
    })

    it('sends one request for two presses, and is busy meanwhile', async () => {
        await open('/projects/web/releases', true)
        let release = () => {}
        server.holdArchive = new Promise<void>((resolve) => {
            release = resolve
        })
        const restore = button('Restore project') as HTMLButtonElement

        await act(async () => {
            restore.click()
            restore.click()
        })
        await settle()

        expect(button('Restoring…')?.disabled).toBe(true)
        expect(patches()).toHaveLength(1)
        await act(async () => release())
        await settle()
        expect(note()).toBeUndefined()
    })
})

describe('archiving a project from its configuration page', () => {
    it('asks first, saying what stops, what still ends and that nothing is deleted', async () => {
        await open('/projects/web', false)
        await press('Archive project')

        expect(document.activeElement?.textContent).toBe('Archive Web?')
        for (const said of [
            'An archived project starts nothing new',
            'What was already sent still runs to its end',
            'Nothing is deleted and the slug stays.'
        ]) {
            expect(container.textContent).toContain(said)
        }
        expect(patches()).toEqual([])

        await press('Keep the project')

        expect(container.textContent).not.toContain('Archive Web?')
        expect(document.activeElement).toBe(button('Archive project'))
        expect(patches()).toEqual([])
    })

    it('archives it and takes the focus to the note', async () => {
        await open('/projects/web', false)
        await press('Archive project')
        await press('Archive project')

        expect(patches().map(({ body }) => body)).toEqual([{ archived: true }])
        expect(note()).toBeDefined()
        expect(document.activeElement).toBe(note()?.parentElement)
        expect(button('Archive project')).toBeUndefined()
    })

    it('is offered only to who may configure the project', async () => {
        server.permissions = []
        await open('/projects/web', false)

        expect(button('Archive project')).toBeUndefined()
    })

    it('shows a refusal and keeps the question', async () => {
        await open('/projects/web', false)
        await press('Archive project')
        server.archiveProblem = forbidden
        await press('Archive project')

        expect(alert()).toContain('Ask a project admin for the builder role.')
        expect(container.textContent).toContain('Archive Web?')
        expect(note()).toBeUndefined()
    })

    it('sends one request for two presses', async () => {
        await open('/projects/web', false)
        await press('Archive project')
        let release = () => {}
        server.holdArchive = new Promise<void>((resolve) => {
            release = resolve
        })
        const confirm = button('Archive project') as HTMLButtonElement

        await act(async () => {
            confirm.click()
            confirm.click()
        })
        await settle()

        expect(button('Archiving…')?.disabled).toBe(true)
        expect(button('Keep the project')?.disabled).toBe(true)
        expect(patches()).toHaveLength(1)
        await act(async () => release())
        await settle()
        expect(note()).toBeDefined()
    })
})

describe('what another read or another person changes meanwhile', () => {
    it('shows the project restored although the list cannot be read afterwards', async () => {
        await open('/projects/web/releases', true)
        server.projectsStatus = 503
        await press('Restore project')

        expect(note()).toBeUndefined()
        expect(container.textContent).toContain('The project is restored.')
    })

    it('shows the project archived although the list cannot be read afterwards', async () => {
        await open('/projects/web', false)
        await press('Archive project')
        server.projectsStatus = 503
        await press('Archive project')

        expect(note()).toBeDefined()
        expect(button('Archive project')).toBeUndefined()
    })

    it.each([
        '/projects/web/releases',
        '/projects/web/releases/new',
        '/projects/web/export',
        '/projects/web'
    ])('says once, on %s, that whether it is archived could not be read', async (path) => {
        server.projectsStatus = 503
        await open(path, true)

        expect(alerts().filter((said) => said.includes('The project list could not be read.'))).toEqual([
            'The project list could not be read.So this page cannot say whether the project is archived.'
        ])
    })

    it('says why there is no button where the role cannot be read', async () => {
        server.accessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Your roles could not be read.' },
            times: 10
        }
        await open('/projects/web', false)

        expect(button('Archive project')).toBeUndefined()
        expect(alerts().filter((said) => said.includes('Your roles could not be read.'))).toHaveLength(1)
        expect(button('Retry checking your roles')).toBeDefined()
    })

    it.each([
        '/projects/web/releases',
        '/projects/web/releases/new',
        '/projects/web/export',
        '/projects/web'
    ])('says once, on %s of an archived project, that the roles cannot be read', async (path) => {
        server.accessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Your roles could not be read.' },
            times: 99
        }
        await open(path, true)

        expect(alerts().filter((said) => said.includes('Your roles could not be read.'))).toHaveLength(1)
    })

    it('asks again from the note on the releases page, and not once the page stopped', async () => {
        server.accessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Your roles could not be read.' },
            times: 99
        }
        await open('/projects/web/releases', true)
        expect(button('Restore project')).toBeUndefined()

        server.working = 'o-2'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(button('Retry checking your roles')?.disabled).toBe(true)

        server.working = 'o-1'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        server.accessProblem = null
        await press('Retry checking your roles')

        expect(button('Restore project')).toBeDefined()
    })

    it('reads the roles under the page’s address, the same for all of the page', async () => {
        server.published = published
        // An id the fixture does not read as the slug.
        server.projects = [{ id: 'p-9', slug: 'web', name: 'Web', archived: true }]
        await render('/projects/web')
        await settle()
        expect(button('Restore project')).toBeDefined()

        const reads = server.requests.filter(({ url }) => /\/projects\/[^/]+\/me$/.test(url))
        expect(reads.length).toBeGreaterThan(0)
        expect([...new Set(reads.map(({ url }) => url))]).toEqual(['/api/v1/projects/web/me'])
    })

    it('archives the project that was asked about, not the one that took its address', async () => {
        await open('/projects/web', false)
        await press('Archive project')
        moveTheAddress(false)
        await press('Archive project')

        expect(patches().map(({ body }) => body)).toEqual([{ archived: true }])
        expect(server.projects.map(({ archived }) => archived)).toEqual([true, false])
    })

    it('closes the question once the address is another project’s', async () => {
        await open('/projects/web', false)
        await press('Archive project')
        moveTheAddress(false)
        await readProjectsAgain()

        expect(container.textContent).not.toContain('Archive Web?')
        expect(container.textContent).not.toContain('Archive Other?')
        expect(button('Archive project')).toBeDefined()
    })

    it('restores the project that was shown, not the one that took its address', async () => {
        await open('/projects/web/releases', true)
        moveTheAddress(true)
        await press('Restore project')

        expect(server.projects.map(({ archived }) => archived)).toEqual([false, true])
    })

    it('leaves the focus where it is when another person restores what was restored here', async () => {
        await open('/projects/web/releases', true)
        await press('Restore project')
        const search = container.querySelector('input[type="search"]') as HTMLInputElement
        search.focus()

        for (const archived of [true, false]) {
            server.projects = [{ id: 'p-1', slug: 'web', name: 'Web', archived }]
            await readProjectsAgain()
        }

        expect(document.activeElement).toBe(search)
    })

    it('leaves the focus in the editor when another person archives what was archived here', async () => {
        server.draft = draftAt(1)
        await open('/projects/web', false)
        await press('Archive project')
        await press('Archive project')
        editor().focus()

        for (const archived of [false, true]) {
            server.projects = [{ id: 'p-1', slug: 'web', name: 'Web', archived }]
            await readProjectsAgain()
        }

        expect(note()).toBeDefined()
        expect(document.activeElement).toBe(editor())
    })

    it('takes the button away where the role was, and keeps the refusal', async () => {
        server.permissions = []
        server.projectPermissions = ['project.configure']
        await open('/projects/web', false)
        await press('Archive project')
        server.archiveProblem = forbidden
        server.projectPermissions = []
        await press('Archive project')

        expect(button('Archive project')).toBeUndefined()
        expect(alerts().join()).toContain('Your roles cannot change it.')
    })

    it('takes the way to restore away where the role was', async () => {
        server.permissions = []
        server.projectPermissions = ['project.configure']
        await open('/projects/web/releases', true)
        server.archiveProblem = forbidden
        server.projectPermissions = []
        await press('Restore project')

        expect(button('Restore project')).toBeUndefined()
        expect(container.textContent).toContain('can restore it.')
        expect(alert()).toContain('Your roles cannot change it.')
    })

    it('asks for the role as the person the page is for', async () => {
        await open('/projects/web/releases', true)
        const asked = server.requests.filter(({ url }) => /\/projects\/[^/]+\/me$/.test(url))

        expect(asked.length).toBeGreaterThan(0)
        expect(asked.map(({ viewer }) => viewer)).toEqual(asked.map(() => 'u-owner'))
    })

    it.each([
        ['', 'No release is ready or building.'],
        ['?status=all', 'This project has no release.']
    ])('suggests no announcement on the empty list of an archived project%s', async (query, said) => {
        await open(`/projects/web/releases${query}`, true)

        expect(container.textContent).toContain(said)
        expect(container.textContent).not.toContain('Announce one from CI')
    })
})
