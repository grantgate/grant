// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Creating a release from the dashboard against a scripted server: who is offered it, the form a release
// type gives, what is sent, and what each answer is said as.

import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    alert,
    button,
    container,
    press,
    queries,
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

// The fixtures record the project `p-1` under its slug, as they answer either.
const posts = () => sent('POST', '/api/v1/projects/web/releases')
const form = () => container.querySelector('form[aria-label="New release"]')
const control = <T extends HTMLElement = HTMLInputElement>(id: string) =>
    container.querySelector(`#${id}`) as unknown as T
const describedAs = (id: string) =>
    (control(id).getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((each) => container.querySelector(`#${each}`)?.textContent)
        .join(' | ')
const link = (label: string) =>
    [...container.querySelectorAll('a')].find((each) => each.textContent === label)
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

describe('who is offered a new release', () => {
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

    it('is on the releases page for who may', async () => {
        server.published = published()
        server.projectPermissions = ['release.create']
        await render('/projects/web/releases')
        await settle()

        expect(link('Create release')?.getAttribute('href')).toBe('/projects/web/releases/new')
    })

    it.each(cases)(
        'is not on the releases page with %s, and the page itself says why',
        async (_, set, why) => {
            server.published = published()
            server.projectPermissions = ['release.create']
            set()
            const router = await render('/projects/web/releases')
            await settle()

            expect(link('Create release')).toBeUndefined()

            await act(async () => {
                await router.navigate({ to: '/projects/$project/releases/new', params: { project: 'web' } })
            })
            await settle()

            expect(container.textContent).toContain(why)
            expect(container.querySelector('form')).toBeNull()
        }
    )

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

    it('says on the releases page why the button cannot be offered, where the roles cannot be read', async () => {
        server.published = published()
        server.accessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Your roles could not be read. Try again.' },
            times: 10
        }
        await render('/projects/web/releases')
        await settle()

        expect(link('Create release')).toBeUndefined()
        expect(alert()).toContain('Your roles could not be read. Try again.')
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
        expect(describedAs('field-notes')).toBe('Left empty, Grant tries its default.')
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

describe('a field whose key every plain object has', () => {
    it('is said to have nothing wrong with it until it has', async () => {
        await open([{ ...webType, fields: [{ key: 'constructor', label: 'Maker', type: 'text' }] }])

        expect(control('field-constructor').getAttribute('aria-invalid')).toBeNull()
        expect(control('field-constructor').getAttribute('aria-describedby')).toBeNull()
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

    it("says in Thai why a default could not be made, the server's reason marked as English", async () => {
        const why = 'There is no filter `nope`'
        server.releaseMade = {
            release: releaseAt('v1.2.3'),
            warnings: [
                {
                    field: 'replicas',
                    message: `default could not render: ${why}`,
                    words: { id: 'release.default_not_rendered', params: { why } }
                }
            ]
        }
        await open()
        await fill('tag', 'v1.2.3')
        await press('Create release')

        await act(async () => {
            await chooseLocale('th', false)
        })
        const quoted = [...(status()?.querySelectorAll('[lang="en"]') ?? [])].map((each) => each.textContent)
        expect(quoted).toEqual([why])
        expect(status()?.textContent).toContain(`Replicas: สร้างค่าเริ่มต้นไม่ได้: ${why}`)
        await act(async () => {
            await chooseLocale('en', false)
        })
    })

    it('says what became of a send once, not again on the way back', async () => {
        const router = await open()
        await fill('tag', 'v1.2.3')
        await press('Create release')

        expect(status()?.textContent).toBe('v1.2.3 is created.')
        expect(router.state.location.state.created).toBeUndefined()

        await act(async () => {
            await router.navigate({ to: '/projects' })
        })
        await settle()
        await act(async () => router.history.back())
        await settle()

        expect(router.state.location.pathname).toBe('/projects/web/releases/rel-v1.2.3')
        expect(container.textContent).not.toContain('is created.')
    })

    it('says nothing of a release from a copy read before the send', async () => {
        const building = releaseAt('v1.2.3', { status: 'building', source: 'manual' })
        server.releases = [building]
        const router = await open(undefined, '/projects/web/releases/rel-v1.2.3')
        await act(async () => {
            await router.navigate({ to: '/projects/$project/releases/new', params: { project: 'web' } })
        })
        await settle()

        server.releaseMade = {
            outcome: 'status_changed',
            release: releaseAt('v1.2.3', {
                status: 'ready',
                source: 'manual',
                fields: { image: 'acme/web:v1.2.3', notes: 'none' }
            })
        }
        let release = () => {}
        server.holdReleaseGet = new Promise((resolve) => {
            release = resolve
        })
        await fill('tag', 'v1.2.3')
        await press('Create release')

        expect(container.textContent).toContain('Loading the release…')
        expect(container.textContent).not.toContain('It stays building')

        await act(async () => release())
        await settle()

        expect(status()?.textContent).toBe('v1.2.3 was already there, and what you added changed its status.')
    })

    /** What the next send answers: a release of the project, so that its page opens. */
    const answersFor = (projectId: string) => {
        server.releaseMade = { release: releaseAt('v1.2.3', { projectId, source: 'manual' }) }
    }

    it('sends to the project the form is for, whatever its name in the address has come to mean', async () => {
        server.projects = [{ id: 'p-9', slug: 'web', name: 'Web' }]
        await open()
        await fill('tag', 'v1.2.3')
        // Renamed, and the name given to another project, with the form open.
        server.projects = [
            { id: 'p-9', slug: 'old', name: 'Web' },
            { id: 'p-2', slug: 'web', name: 'New web' }
        ]
        answersFor('p-9')
        await press('Create release')

        expect(sent('POST', '/api/v1/projects/p-9/releases')).toHaveLength(1)
        expect(posts()).toEqual([])
    })

    it('starts over where another project is under the address', async () => {
        await open()
        await fill('tag', 'v1.0.0')
        server.projects = [{ id: 'p-2', slug: 'web', name: 'New web' }]
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['projects'] })
        })
        await settle()

        expect(control('tag').value).toBe('')
        await fill('tag', 'v1.2.3')
        answersFor('p-2')
        await press('Create release')

        expect(sent('POST', '/api/v1/projects/p-2/releases')).toHaveLength(1)
        expect(posts()).toEqual([])
    })

    it('says that the configuration could not be read again, and reads it when asked', async () => {
        await open()
        await fill('tag', 'v1.2.3')
        server.published = { ...published([webType, appType]), revisionId: 'r-2' }
        server.configFailures = 99
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['config'] })
        })
        await settle()

        expect(alert()).toContain('could not be read again, so this page may be out of date.')
        expect(control('tag').value).toBe('v1.2.3')
        expect(button('Reload the form')).toBeUndefined()

        server.configFailures = 0
        let release = () => {}
        server.holdConfigGet = new Promise((resolve) => {
            release = resolve
        })
        await press('Retry reading the configuration')

        // While it reads, it says that pressing does nothing.
        expect(button('Reading…')?.getAttribute('aria-disabled')).toBe('true')
        await act(async () => release())
        await settle()
        expect(button('Retry reading the configuration')).toBeUndefined()
        expect(button('Reload the form')).toBeDefined()
    })

    it('is built from what is read on this visit, not from a copy kept from before', async () => {
        server.published = published()
        server.projectPermissions = ['release.create']
        const router = await render('/projects/web/releases')
        await settle()
        server.published = { ...published([appType]), revisionId: 'r-2' }
        let release = () => {}
        server.holdConfigGet = new Promise((resolve) => {
            release = resolve
        })

        await act(async () => {
            await router.navigate({ to: '/projects/$project/releases/new', params: { project: 'web' } })
        })
        await settle()

        expect(form()).toBeNull()
        expect(container.textContent).toContain('Loading…')

        await act(async () => release())
        await settle()

        expect(control<HTMLSelectElement>('type').value).toBe('app')
        expect(container.textContent).not.toContain('published anew')
    })

    it('says what became of a send also where the new release cannot be read', async () => {
        await open()
        let release = () => {}
        server.holdReleaseGet = new Promise((resolve) => {
            release = resolve
        })
        await fill('tag', 'v1.2.3')
        await press('Create release')
        server.releases = []
        await act(async () => release())
        await settle()

        expect(status()?.textContent).toBe('v1.2.3 is created.')
        expect(alert()).toContain('There is no such release in this organization.')
    })

    it('takes a text with lines, and sends it as it is', async () => {
        await open()
        await fill('tag', 'v1.2.3')

        expect(control('field-notes').tagName).toBe('TEXTAREA')
        await type(control<HTMLTextAreaElement>('field-notes'), 'First line\nSecond line')
        await press('Create release')

        expect(posts()[0]?.body).toMatchObject({ fields: { notes: 'First line\nSecond line' } })
    })

    it('holds the form still while it sends, so that a refusal is about what is shown', async () => {
        await open([webType, appType])
        await choose('type', 'web')
        await fill('tag', 'v1.2.3')
        await fill('field-image', 'acme/web:v1.2.3')
        server.releaseProblem = {
            status: 422,
            body: {
                code: 'release.invalid_fields',
                detail: 'A field is not valid.',
                details: { issues: [{ field: 'image', message: 'No such image.' }] }
            }
        }
        let release = () => {}
        server.holdRelease = new Promise((resolve) => {
            release = resolve
        })
        control('field-image').focus()
        await press('Create release')

        await choose('type', 'app')
        await fill('tag', 'v9.9.9')
        await fill('field-image', 'another')

        expect(control<HTMLSelectElement>('type').value).toBe('web')
        expect(control('tag').value).toBe('v1.2.3')
        expect(control('field-image').value).toBe('acme/web:v1.2.3')
        for (const id of ['type', 'tag', 'field-image', 'commit']) {
            expect(control(id).getAttribute('aria-disabled')).toBe('true')
            expect(control(id).disabled).toBe(false)
        }

        await act(async () => release())
        await settle()

        expect(describedAs('field-image')).toContain('No such image.')
        expect(control('tag').getAttribute('aria-disabled')).toBeNull()
        await fill('tag', 'v1.2.4')
        expect(control('tag').value).toBe('v1.2.4')
    })
})

describe('the roles read again while the form is filled in', () => {
    const readAgain = async () => {
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['project-access'] })
        })
        await settle()
    }

    it.each([
        ['a failed read', 503, 'unavailable', 'Your roles could not be checked again', false],
        ['a refusal', 403, 'auth.forbidden', 'So this page cannot say whether you may create releases.', true]
    ])('keeps what was typed over %s', async (_, status, code, said, blocked) => {
        await open()
        await fill('tag', 'v1.2.3')
        server.accessProblem = { status, body: { code, detail: 'No roles.' }, times: 99 }

        await readAgain()

        expect(control<HTMLInputElement>('tag').value).toBe('v1.2.3')
        expect(alert()).toContain(said)
        expect(button('Retry checking your roles') === undefined).toBe(blocked)
        expect((button('Create release') as HTMLButtonElement).disabled).toBe(blocked)
    })
})

describe('a release the server refuses', () => {
    const refusal = (code: string, more: Record<string, unknown> = {}, status = 422) => ({
        status,
        body: { code, detail: `Refused as ${code}.`, hint: 'Do this about it.', ...more }
    })

    async function refused(problem: ReturnType<typeof refusal>) {
        await open()
        await fill('tag', 'v1.2.3')
        server.releaseProblem = problem
        await press('Create release')
    }

    it('says what is wrong and how to fix it, takes the focus there, and keeps what was typed', async () => {
        await refused(refusal('release.no_matching_type'))

        expect(alert()).toBe('Refused as release.no_matching_type.Do this about it.')
        expect(document.activeElement?.querySelector('[role="alert"]')).not.toBeNull()
        expect(control('tag').value).toBe('v1.2.3')
        expect(button('Create release')?.disabled).toBe(false)
    })

    it.each<[string, Record<string, unknown>, string]>([
        [
            'release.invalid_fields',
            { issues: [{ field: 'image', message: 'Image must be an image reference' }] },
            'Image must be an image reference'
        ],
        ['release.missing_fields', { missing: ['image'] }, 'Image is required.']
    ])('puts what %s says of a field beside it', async (code, details, words) => {
        await refused(refusal(code, { details }))

        expect(describedAs('field-image')).toContain(words)
        expect(control('field-image').getAttribute('aria-invalid')).toBe('true')
    })

    it('links to the release that is already there', async () => {
        await refused(refusal('release.exists', { details: { releaseId: 'rel-v1.2.3' } }, 409))

        expect(link('Open the release that is there')?.getAttribute('href')).toBe(
            '/projects/web/releases/rel-v1.2.3'
        )
    })

    it('opens what is under More where the refusal is about it', async () => {
        await refused(refusal('release.invalid_commit'))

        expect(container.querySelector('details')?.open).toBe(true)
    })

    it('keeps everything that was typed', async () => {
        const typed: Record<string, string> = {
            tag: 'v1.2.3',
            'field-image': 'acme/web:v1',
            'field-notes': 'two words',
            'field-replicas': '3',
            'field-preview': 'https://acme.test/preview',
            commit: 'abc1234',
            ref: 'main',
            url: 'https://ci.acme.example/7'
        }
        await open()
        for (const [id, value] of Object.entries(typed)) await fill(id, value)
        await type(control<HTMLTextAreaElement>('field-extra'), '{"canary": true}')
        await choose('field-lane', 'beta')
        server.releaseProblem = refusal('release.no_matching_type')
        await press('Create release')

        for (const [id, value] of Object.entries(typed)) expect([id, control(id).value]).toEqual([id, value])
        expect(control('field-extra').value).toBe('{"canary": true}')
        expect(control('field-lane').value).toBe('beta')
    })

    it.each<[string, () => void]>([
        [
            'the server failed',
            () => {
                server.releaseProblem = { status: 502, body: {} }
            }
        ],
        [
            'no answer came',
            () => {
                vi.mocked(fetch).mockImplementationOnce(async () => {
                    throw new TypeError('Failed to fetch')
                })
            }
        ]
    ])('says that it is not known whether the release was made where %s', async (_, fail) => {
        await open()
        await fill('tag', 'v1.2.3')
        fail()
        await press('Create release')

        expect(alert()).toContain(
            'It is not known whether the release was made. Sending the same again is safe: a release is not made twice, and a value it holds is never replaced.'
        )
        expect(control('tag').value).toBe('v1.2.3')

        // Sent again, the server says what is there.
        server.releaseMade = { outcome: 'unchanged', release: releaseAt('v1.2.3') }
        await press('Create release')
        expect(status()?.textContent).toBe('v1.2.3 was already there. Nothing was changed.')
    })

    it('shows what the server sends as text, and no address that is not http as a link', async () => {
        const markup = '<img src=x onerror=alert(1)><b>bold</b>'
        server.releaseMade = {
            release: releaseAt('v1.2.3', { url: 'javascript:alert(1)' }),
            warnings: [{ field: 'image', message: markup }]
        }
        await open([{ ...webType, name: markup, fields: [{ key: 'image', label: markup, type: 'text' }] }])

        expect(container.querySelector('#field-image')?.parentElement?.textContent).toContain(markup)
        await fill('tag', 'v1.2.3')
        server.releaseProblem = refusal('release.invalid_tag', { detail: markup, hint: markup })
        await press('Create release')
        expect(alert()).toBe(markup + markup)
        expect(container.querySelector('img, b')).toBeNull()

        await press('Create release')
        expect(status()?.textContent).toContain(`${markup}: ${markup}`)
        expect(container.querySelector('img, b, a[href^="javascript"]')).toBeNull()
    })

    it('says in Thai why a release made by hand is refused, at the form and beside each field', async () => {
        const words = (id: string, params?: Record<string, string>) => ({ id, ...(params && { params }) })
        const field = words('release.field_invalid.url', { label: 'Image' })
        await refused(
            refusal('release.invalid_fields', {
                detail: 'Image must be an https:// URL.',
                hint: 'Fix the field values and create the release again.',
                words: {
                    title: [words('release.not_created')],
                    message: [field],
                    hint: [words('release.invalid_fields_fix', { by: 'hand' })]
                },
                details: {
                    issues: [{ field: 'image', message: 'Image must be an https:// URL', words: field }]
                }
            })
        )

        await act(async () => {
            await chooseLocale('th', false)
        })

        expect(alert()).toBe('Image ต้องเป็น URL แบบ https://แก้ค่าของ field แล้วสร้าง Release อีกครั้ง')
        expect(describedAs('field-image')).toContain('Image ต้องเป็น URL แบบ https://')
        expect(describedAs('field-image')).not.toContain('must be')
        expect(container.querySelector('#field-image-mistake [lang="en"]')).toBeNull()

        await act(async () => {
            await chooseLocale('en', false)
        })
        expect(describedAs('field-image')).toContain('Image must be an https:// URL')
    })

    it('marks as English what it cannot say of a field, and of a body that is not valid', async () => {
        await refused(
            refusal('validation.failed', {
                errors: [{ pointer: '/tag', code: 'too_big', message: 'Too long' }]
            })
        )

        await act(async () => {
            await chooseLocale('th', false)
        })

        const english = [...container.querySelectorAll('[role="alert"] li [lang="en"]')]
        expect(english.map((each) => each.textContent)).toEqual(['Too long'])

        await act(async () => {
            await chooseLocale('en', false)
        })
    })

    it('lists what a body that is not valid has wrong', async () => {
        await refused(refusal('validation.failed', { errors: [{ pointer: '/tag', message: 'Too long' }] }))

        expect(alert()).toContain('tag: Too long')
    })

    it('offers to restore a project archived meanwhile, and asks for no request by hand', async () => {
        server.permissions = ['project.configure']
        await open()
        await fill('tag', 'v1.2.3')
        server.releaseProblem = refusal(
            'project.archived',
            { hint: 'Restore it with PATCH /api/v1/projects/web and {"archived": false}.' },
            409
        )
        server.projects = [{ id: 'p-1', slug: 'web', name: 'Web', archived: true }]
        await press('Create release')

        expect(container.textContent).not.toContain('PATCH')
        expect(alert()).toContain('Restore the project, then create the release again.')
        expect(button('Restore project')).toBeDefined()
        // What was typed waits for the restore.
        expect(control('tag').value).toBe('v1.2.3')
        expect(button('Create release')?.disabled).toBe(true)
    })
})

describe('a configuration published while the form is open', () => {
    const region = { key: 'region', label: 'Region', type: 'text', required: true }
    const anew = () => ({
        ...published([
            {
                ...webType,
                fields: [
                    ...webType.fields.filter(({ key }) => key !== 'lane'),
                    { key: 'lane', label: 'Lane', type: 'enum', options: ['stable'] },
                    region
                ]
            }
        ]),
        revisionId: 'r-2',
        number: 2
    })

    it('keeps the form until asked, then reloads it with the tag and what still fits', async () => {
        await open()
        await fill('tag', 'v1.2.3')
        await fill('field-image', 'acme/web:v1')
        await choose('field-lane', 'beta')
        server.published = anew()
        server.releaseProblem = {
            status: 422,
            body: {
                code: 'release.missing_fields',
                detail: 'Required fields are missing: region.',
                hint: 'Fill in region, then create the release again.',
                details: { missing: ['region'] }
            }
        }
        await press('Create release')

        expect(alert()).toContain('Required fields are missing: region.')
        expect(status()?.textContent).toContain('The configuration was published anew')
        // Not until it is asked for.
        expect(container.querySelector('#field-region')).toBeNull()

        await press('Reload the form')

        expect(container.querySelector('#field-region')).not.toBeNull()
        expect(control('tag').value).toBe('v1.2.3')
        expect(control('field-image').value).toBe('acme/web:v1')
        // The choice that is no longer offered is not sent unseen.
        expect(control('field-lane').value).toBe('')
        expect(alert()).toBe('')
        expect(status()).toBeNull()
        expect(document.activeElement?.id).toBe('tag')
        await press('Create release')
        expect(posts().at(-1)?.body).toEqual({ tag: 'v1.2.3', type: 'web', fields: { image: 'acme/web:v1' } })
    })

    it('says so also where nothing was sent yet, and leaves the choice of type made', async () => {
        await open()
        await fill('tag', 'v1.2.3')
        server.published = { ...published([webType, appType]), revisionId: 'r-2', number: 2 }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['config'] })
        })
        await settle()

        expect(status()?.textContent).toContain('The configuration was published anew')
        await press('Reload the form')

        expect(control<HTMLSelectElement>('type').value).toBe('web')
        expect(control('tag').value).toBe('v1.2.3')
    })
})
