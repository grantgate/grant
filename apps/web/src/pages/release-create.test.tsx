// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Creating a release from the dashboard against a scripted server: who is offered it, the form a release
// type gives, what is sent, and what each answer is said as.

import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    alert,
    button,
    container,
    press,
    releaseAt,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()
afterEach(() => vi.unstubAllEnvs())

const webType = {
    id: 'web',
    name: 'Web app',
    detection: { sources: [{ kind: 'api' }, { kind: 'manual' }] },
    matching: { tagPattern: { syntax: 'regex', value: 'v\\d+\\.\\d+\\.\\d+' } },
    fields: [
        { key: 'image', label: 'Image', type: 'image_ref', required: true },
        { key: 'notes', label: 'Notes', type: 'text', required: true, default: 'none' },
        { key: 'replicas', label: 'Replicas', type: 'number' },
        { key: 'lane', label: 'Lane', type: 'enum', options: ['stable', 'beta'] },
        { key: 'extra', label: 'Extra', type: 'json' },
        { key: 'due', label: 'Due', type: 'datetime' },
        { key: 'preview', label: 'Preview', type: 'url' }
    ]
}
const appType = {
    id: 'app',
    name: 'Mobile app',
    detection: { sources: [{ kind: 'manual' }] },
    matching: { tagPattern: { syntax: 'glob', value: 'm*' } },
    fields: []
}
const ciType = {
    id: 'ci',
    name: 'Built by CI',
    detection: { sources: [{ kind: 'ci_run', workflow: 'build.yml' }] },
    matching: { tagPattern: { value: 'c*' } },
    fields: []
}
const published = (releaseTypes: unknown[] = [webType, ciType]) => ({
    revisionId: 'r-1',
    number: 1,
    publishedAt: '2026-12-10T08:00:00.000Z',
    document: { schemaVersion: 1, project: { slug: 'web', name: 'Web' }, releaseTypes }
})

const posts = () => sent('POST', '/api/v1/projects/web/releases')
const control = <T extends HTMLElement = HTMLInputElement>(id: string) =>
    container.querySelector(`#${id}`) as unknown as T
const describedAs = (id: string) =>
    (control(id).getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((each) => container.querySelector(`#${each}`)?.textContent)
        .join(' | ')
const status = () => container.querySelector('[role="status"]')

async function choose(id: string, value: string) {
    await act(async () => {
        const field = control<HTMLSelectElement>(id)
        field.value = value
        field.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}

const fill = async (id: string, value: string) => type(control(id), value)

/** The form, for a deployer of a project whose published types are these. */
async function open(releaseTypes?: unknown[], path = '/projects/web/releases/new') {
    server.published = published(releaseTypes)
    server.projectPermissions = ['release.create']
    const router = await render(path)
    await settle()

    return router
}

describe('who may use the page', () => {
    const cases: Array<[string, () => void, string]> = [
        [
            'a person with no role that creates releases',
            () => {
                server.projectPermissions = []
            },
            'can give you the deployer role.'
        ],
        [
            'an archived project',
            () => {
                server.projects = [{ id: 'p-1', slug: 'web', name: 'Web', archived: true }]
            },
            'An archived project takes no new releases. Restore it to create one.'
        ],
        [
            'nothing published',
            () => {
                server.published = null
            },
            'Nothing is published yet, so this project has no release type.'
        ],
        [
            'no release type that takes one made by hand',
            () => {
                server.published = published([ciType])
            },
            'No release type of this project takes a release made by hand.'
        ]
    ]

    it.each(cases)('says why there is no form for %s', async (_, set, why) => {
        server.published = published()
        server.projectPermissions = ['release.create']
        set()
        await render('/projects/web/releases/new')
        await settle()

        expect(container.textContent).toContain(why)
        expect(container.querySelector('form')).toBeNull()
    })

    it('keeps the way to restore an archived project on the page', async () => {
        server.projects = [{ id: 'p-1', slug: 'web', name: 'Web', archived: true }]
        server.permissions = ['project.configure']
        await open()

        expect(button('Restore project')).toBeDefined()
    })

    it('asks again for roles that could not be read', async () => {
        server.published = published()
        server.projectPermissions = ['release.create']
        server.accessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Your roles could not be read.' },
            times: 99
        }
        await render('/projects/web/releases/new')
        await settle()
        expect(container.querySelector('form')).toBeNull()

        server.accessProblem = null
        await press('Retry checking your roles')

        expect(container.querySelector('form')).not.toBeNull()
    })

    it('says that a project is not there', async () => {
        await render('/projects/typo/releases/new')
        await settle()

        expect(alert()).toContain('There is no project typo in this organization.')
        expect(container.querySelector('form')).toBeNull()
    })
})

describe('the form a release type gives', () => {
    it('has a control per field in the type’s order, saying what each takes', async () => {
        vi.stubEnv('TZ', 'Asia/Bangkok')
        await open()

        expect([...container.querySelectorAll('form label')].map((each) => each.textContent)).toEqual([
            'Release type (required)',
            'Tag (required)',
            'Image (required)',
            'Notes (required)',
            'Replicas',
            'Lane',
            'Extra',
            'Due',
            'Preview',
            'Commit',
            'Branch or ref',
            'Link'
        ])
        expect(describedAs('tag')).toBe('Tags of this type match v\\d+\\.\\d+\\.\\d+, a regular expression.')
        expect(describedAs('field-notes')).toBe('Filled in when left empty.')
        expect(describedAs('field-due')).toBe('Your time zone, UTC+07:00.')
        expect(control('field-image').getAttribute('aria-required')).toBe('true')
        // The server says what is missing: a type may take a release that is still to be filled in.
        expect(control('field-image').required).toBe(false)
        expect(control('field-due').type).toBe('datetime-local')
        expect(control<HTMLTextAreaElement>('field-extra').tagName).toBe('TEXTAREA')
        expect([...control<HTMLSelectElement>('field-lane').options].map((option) => option.value)).toEqual([
            '',
            'stable',
            'beta'
        ])
        // The one type that takes it is chosen already; CI’s is not offered.
        expect([...control<HTMLSelectElement>('type').options].map((option) => option.text)).toEqual([
            'Web app'
        ])
    })

    it('asks which type where several take one, and keeps what was typed for each', async () => {
        await open([webType, ciType, appType])

        expect(control<HTMLSelectElement>('type').value).toBe('')
        expect(container.querySelector('#field-image')).toBeNull()
        await choose('type', 'web')
        await fill('field-image', 'acme/web:v1')
        await choose('type', 'app')

        expect(container.querySelector('#field-image')).toBeNull()
        expect(describedAs('tag')).toBe('Tags of this type match m*, a glob pattern.')
        await choose('type', 'web')
        expect(control('field-image').value).toBe('acme/web:v1')
    })
})

describe('sending a release', () => {
    it('sends what was filled in, then shows the release and says it is created', async () => {
        vi.stubEnv('TZ', 'Asia/Bangkok')
        const router = await open()

        await fill('tag', '  v1.2.3 ')
        await fill('field-image', ' registry.acme.example/web:v1.2.3 ')
        await fill('field-replicas', '3')
        await choose('field-lane', 'beta')
        await type(control<HTMLTextAreaElement>('field-extra'), '{"canary": true}')
        await fill('field-due', '2026-12-26T10:30')
        await fill('commit', 'abc1234')
        await fill('ref', 'main')
        await fill('url', 'https://ci.acme.example/7')
        await press('Create release')

        expect(posts().map(({ body, viewer }) => ({ body, viewer }))).toEqual([
            {
                viewer: 'u-owner',
                body: {
                    tag: 'v1.2.3',
                    type: 'web',
                    commit: 'abc1234',
                    ref: 'main',
                    url: 'https://ci.acme.example/7',
                    fields: {
                        image: 'registry.acme.example/web:v1.2.3',
                        replicas: '3',
                        lane: 'beta',
                        extra: { canary: true },
                        due: '2026-12-26T10:30:00+07:00'
                    }
                }
            }
        ])
        expect(router.state.location.pathname).toBe('/projects/web/releases/rel-v1.2.3')
        expect(status()?.textContent).toBe('v1.2.3 is created.')
        expect(document.activeElement).toBe(status())
    })

    it('leaves out what is empty, so that the server applies the defaults', async () => {
        await open()
        await fill('tag', 'v1.2.3')
        await fill('field-replicas', '   ')
        await press('Create release')

        expect(posts()[0]?.body).toEqual({ tag: 'v1.2.3', type: 'web' })
    })

    it('says of a field that is not JSON before anything is sent, and goes to it', async () => {
        await open()
        await fill('tag', 'v1.2.3')
        await type(control<HTMLTextAreaElement>('field-extra'), '{canary}')
        await press('Create release')

        expect(posts()).toEqual([])
        expect(describedAs('field-extra')).toContain('Extra is not JSON.')
        expect(control('field-extra').getAttribute('aria-invalid')).toBe('true')
        expect(document.activeElement?.id).toBe('field-extra')
    })

    it('sends once however often it is pressed', async () => {
        let release = () => {}
        await open()
        server.holdRelease = new Promise((resolve) => {
            release = resolve
        })
        await fill('tag', 'v1.2.3')
        const submit = button('Create release') as HTMLButtonElement

        await act(async () => {
            submit.click()
            submit.click()
        })
        await settle()

        expect(posts()).toHaveLength(1)
        expect(button('Creating…')?.disabled).toBe(true)
        await act(async () => release())
        await settle()
        expect(posts()).toHaveLength(1)
    })

    it('does not take back someone who has left the page', async () => {
        let release = () => {}
        const router = await open()
        server.holdRelease = new Promise((resolve) => {
            release = resolve
        })
        await fill('tag', 'v1.2.3')
        await press('Create release')
        await act(async () => {
            await router.navigate({ to: '/projects' })
        })
        await act(async () => release())
        await settle()

        expect(router.state.location.pathname).toBe('/projects')
    })

    it('opens the release under the project’s slug where the URL holds its id', async () => {
        const router = await open(undefined, '/projects/p-1/releases/new')
        await fill('tag', 'v1.2.3')
        await press('Create release')

        expect(router.state.location.pathname).toBe('/projects/web/releases/rel-v1.2.3')
        expect(status()?.textContent).toBe('v1.2.3 is created.')
    })

    it('names the offset of the day chosen, and sends it', async () => {
        vi.stubEnv('TZ', 'Europe/London')
        await open()
        await fill('tag', 'v1.2.3')
        await fill('field-due', '2026-07-01T10:00')

        expect(describedAs('field-due')).toBe('Your time zone, UTC+01:00.')
        await fill('field-due', '2026-01-01T10:00')
        expect(describedAs('field-due')).toBe('Your time zone, UTC+00:00.')
        await fill('field-due', '2026-07-01T10:00')
        await press('Create release')
        expect(posts()[0]?.body).toMatchObject({ fields: { due: '2026-07-01T10:00:00+01:00' } })
    })

    it('says that nothing was changed of a release that was already there', async () => {
        server.releaseMade = { outcome: 'unchanged', release: releaseAt('v1.2.3') }
        await open()
        await fill('tag', 'v1.2.3')
        await press('Create release')

        expect(status()?.textContent).toBe('v1.2.3 was already there. Nothing was changed.')
    })

    it('says which fields a building release waits for, and the other warnings', async () => {
        server.releaseMade = {
            release: releaseAt('v1.2.3', { status: 'building', source: 'manual' }),
            warnings: [
                { field: 'image', message: 'image is required before the release can be ready' },
                { field: 'replicas', message: 'default must be a number' },
                // Of a field named as missing above, and not the same thing said again.
                { field: 'notes', message: 'default is too long' },
                { field: 'notes', message: 'notes is required before the release can be ready' }
            ]
        }
        await open()
        await fill('tag', 'v1.2.3')
        await press('Create release')

        expect(status()?.textContent).toBe(
            'v1.2.3 is created.' +
                'It stays building until these are filled in: Image, Notes. Create it again with them, under the same tag.' +
                'Replicas: default must be a numberNotes: default is too long'
        )
    })

    it('takes a text with lines, and sends it as it is', async () => {
        await open()
        await fill('tag', 'v1.2.3')

        expect(control('field-notes').tagName).toBe('TEXTAREA')
        await type(control<HTMLTextAreaElement>('field-notes'), 'First line\nSecond line')
        await press('Create release')

        expect(posts()[0]?.body).toMatchObject({ fields: { notes: 'First line\nSecond line' } })
    })
})
