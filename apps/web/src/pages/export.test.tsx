// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Exporting a project, against the scripted server (04 §17.1, 14 §2.4).

import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
    alert,
    button,
    container,
    press,
    queries,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const document = {
    schemaVersion: 1,
    project: { slug: 'web', name: 'Web' },
    sources: [
        { id: 'repo', connection: '0193a3c4-0000-7000-8000-000000000001', kind: 'github', repo: 'acme/web' }
    ],
    variables: [
        { key: 'REGION', value: 'ap-southeast-1' },
        { key: 'NOTE', value: 'line 1\nline 2' }
    ]
}

const envelope = {
    kind: 'grant.project',
    exportVersion: 1,
    placeholders: { CONNECTION_GITHUB: { type: 'connection' } },
    document
}

const label = (text: string) =>
    [...container.querySelectorAll('label')].find((each) =>
        each.textContent?.includes(text)
    ) as HTMLLabelElement
const input = (text: string) => label(text).querySelector('input') as HTMLInputElement

async function click(element: HTMLElement) {
    await act(async () => element.click())
    await settle()
}

function publish() {
    server.published = { revisionId: 'r-1', number: 3, publishedAt: '2026-12-10T10:00:00.000Z', document }
}

describe('exporting a project', () => {
    it('sends the values chosen to leave out, and offers the file to download or copy', async () => {
        publish()
        server.exportAnswer = envelope
        const writeText = vi.fn(async () => {})
        const made: Blob[] = []
        const madeUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
            made.push(blob as Blob)
            return `blob:grant/${made.length}`
        })
        const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
        await render('/projects/web/export')

        expect(container.textContent).toContain('Exports revision 3 as published.')
        await click(input('The emails of people'))
        await click(input('The value of variable REGION'))
        await click(input('The repository of source repo'))
        const inked = () => [...container.querySelectorAll('.btn--main')].map((each) => each.textContent)
        expect(inked()).toEqual(['Export'])
        await press('Export')
        // With a file made, taking it is what is next.
        expect(inked()).toEqual(['Download'])

        expect(sent('POST', '/projects/web/export').map((request) => request.body)).toEqual([
            {
                kind: 'grant.project',
                choices: { channelTargets: false, users: true, variables: ['REGION'], repos: ['repo'] },
                revision: 3
            }
        ])

        const text = `${JSON.stringify(envelope, null, 4)}\n`
        expect(container.textContent).toContain('Made from revision 3 of the configuration.')
        const file = container.querySelector('textarea[aria-label="Exported file"]') as HTMLTextAreaElement
        expect(file.value).toBe(text)

        const download = [...container.querySelectorAll('a')].find((each) => each.textContent === 'Download')
        expect(download?.getAttribute('download')).toBe('web.grant.json')
        // A Blob, as large as the file may be: a `data:` URL of a large one would fail to download.
        expect(download?.getAttribute('href')).toBe('blob:grant/1')
        expect(await made[0]?.text()).toBe(text)

        await press('Copy')
        expect(writeText).toHaveBeenCalledWith(text)
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Copied.')

        // Another choice: the file shown is no longer the one asked for, and its URL is let go.
        await click(input('The value of variable REGION'))
        expect(container.querySelector('textarea[aria-label="Exported file"]')).toBeNull()
        expect(revoked).toHaveBeenCalledWith('blob:grant/1')
        madeUrl.mockRestore()
        revoked.mockRestore()
    })

    it('exports a template with its metadata, leaving out every channel target and email', async () => {
        publish()
        server.exportAnswer = {
            status: 422,
            body: {
                code: 'export.invalid',
                detail: 'Fix what is listed in errors, then export again.',
                errors: [
                    {
                        code: 'CFG-103',
                        severity: 'error',
                        path: 'metadata.version',
                        pointer: ['metadata', 'version'],
                        message: 'Expected a version such as 1.2.0'
                    }
                ]
            }
        }
        await render('/projects/web/export')

        await click(input('A template'))
        expect(input('Where each channel posts')).toMatchObject({ checked: true, disabled: true })
        expect(input('The emails of people')).toMatchObject({ checked: true, disabled: true })

        await type(input('Name'), ' Web app ')
        await type(input('Version'), '1')
        await type(input('Description'), 'Ship a web app.')
        await type(input('Summary'), ' On GitHub. ')
        await press('Export')

        expect(sent('POST', '/projects/web/export').at(-1)?.body).toEqual({
            kind: 'grant.template',
            choices: { variables: [], repos: [] },
            metadata: { id: 'web', name: 'Web app', version: '1', description: 'Ship a web app.' },
            docs: { summary: 'On GitHub.' },
            revision: 3
        })
        expect(alert()).toContain('Fix what is listed in errors')
        expect(container.textContent).toContain('metadata.version Expected a version such as 1.2.0')

        // Changing what it is about leaves the refusal behind.
        await type(input('Version'), '1.0.0')
        expect(alert()).toBe('')
        expect(container.textContent).not.toContain('metadata.version')
    })

    it('shows no file made from choices changed while it was being made', async () => {
        publish()
        server.exportAnswer = envelope
        let release = () => {}
        server.holdExport = new Promise<void>((resolve) => {
            release = resolve
        })
        await render('/projects/web/export')

        await press('Export')
        await click(input('The value of variable REGION'))
        await act(async () => release())
        await settle()

        expect(container.querySelector('textarea[aria-label="Exported file"]')).toBeNull()
        await press('Export')
        expect(container.querySelector('textarea[aria-label="Exported file"]')).not.toBeNull()
    })

    it('loads the configuration again when the choices no longer match what is published', async () => {
        publish()
        server.exportAnswer = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'What to leave out names what revision 4, published now, does not have. Load the page again and choose again.',
                errors: [
                    {
                        pointer: '/choices/variables/0',
                        code: 'not_found',
                        message: 'Revision 4 has no variable REGION.'
                    }
                ]
            }
        }
        await render('/projects/web/export')
        const reads = () => sent('GET', '/projects/web/config').length
        const before = reads()

        await click(input('The value of variable REGION'))
        await click(input('The repository of source repo'))
        await press('Export')

        expect(alert()).toContain('published now, does not have')
        expect(container.textContent).toContain('Revision 4 has no variable REGION.')
        expect(reads()).toBe(before + 1)

        // Revision 4, read in the background, has no REGION and no source repo: said, and nothing is
        // exported until the person chooses again from it.
        server.published = {
            revisionId: 'r-4',
            number: 4,
            publishedAt: '2026-12-11T10:00:00.000Z',
            document: {
                ...document,
                variables: [
                    { key: 'AWS_REGION', value: 'eu-west-1' },
                    { key: 'NOTE', value: 'line 1\nline 2' }
                ],
                sources: []
            }
        }
        server.exportAnswer = envelope
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['config'] })
        })
        await settle()
        expect(alert()).toContain(
            'Revision 4 was published since you chose from revision 3: it may hold values you were not offered to leave out, and no longer has the variable REGION, source repo you ticked.'
        )
        expect(button('Export')?.disabled).toBe(true)

        await press('Choose from revision 4')
        expect(container.textContent).toContain('Exports revision 4 as published.')
        expect(input('The value of variable AWS_REGION').checked).toBe(false)
        await press('Export')
        expect(sent('POST', '/projects/web/export').at(-1)?.body).toMatchObject({
            choices: { variables: [], repos: [] },
            revision: 4
        })
    })

    it('tells a ticked value that can no longer be left out from one that is gone', async () => {
        publish()
        await render('/projects/web/export')
        await click(input('The value of variable REGION'))

        server.published = {
            revisionId: 'r-4',
            number: 4,
            publishedAt: '2026-12-11T10:00:00.000Z',
            document: { ...document, variables: [{ key: 'REGION', value: 'eu\nus' }] }
        }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['config'] })
        })
        await settle()

        expect(alert()).toContain(
            'you can no longer leave out variable REGION (its value spans lines or holds control characters).'
        )
        expect(alert()).not.toContain('no longer has the variable REGION')
    })

    it('offers the choices again when a newer revision was published since the page loaded', async () => {
        publish()
        server.exportAnswer = {
            status: 409,
            body: {
                code: 'export.revision_changed',
                detail: 'Revision 4 is published now, not revision 3 that you chose from: what it adds was not offered to leave out.'
            }
        }
        await render('/projects/web/export')
        const reads = () => sent('GET', '/projects/web/config').length
        const before = reads()

        await press('Export')

        expect(alert()).toContain('Revision 4 is published now, not revision 3')
        expect(reads()).toBe(before + 1)
    })

    it('keeps in a value no placeholder could take back, and says why', async () => {
        publish()
        await render('/projects/web/export')

        expect(input('The value of variable NOTE')).toMatchObject({ disabled: true, checked: false })
        expect(label('The value of variable NOTE').textContent).toContain(
            'stays: it spans lines or holds control characters'
        )
        expect(input('The value of variable REGION').disabled).toBe(false)
    })

    it('chooses from what it reads itself, not from an older copy another page left', async () => {
        publish()
        // Releases reads revision 3; revision 4 is published before Export opens.
        const router = await render('/projects/web/releases')
        server.published = {
            revisionId: 'r-4',
            number: 4,
            publishedAt: '2026-12-11T10:00:00.000Z',
            document
        }
        await act(async () => {
            await router.navigate({ to: '/projects/$project/export', params: { project: 'web' } })
        })
        await settle()

        expect(container.textContent).toContain('Exports revision 4 as published.')
        expect(alert()).toBe('')
        expect(button('Export')?.disabled).toBe(false)
    })

    it('says to publish the configuration before exporting it', async () => {
        await render('/projects/web/export')

        expect(container.textContent).toContain('This project has no published configuration yet.')
        expect(container.querySelector('form')).toBeNull()
    })

    it('keeps what is said of reading the configuration out of the two columns', async () => {
        await render('/projects/web/export')
        const said = () =>
            [...container.querySelectorAll('p')].find((each) =>
                each.textContent?.includes('no published configuration')
            )
        expect(said()?.closest('.split')).toBeNull()

        publish()
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['config'] })
        })
        await settle()
        // Read again and failed, with what was read before kept.
        server.configFailures = 99
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['config'] })
        })
        await settle()

        expect(container.querySelector('form')?.closest('.split')).not.toBeNull()
        expect(container.querySelector('[role="alert"]')).not.toBeNull()
        expect(container.querySelector('[role="alert"]')?.closest('.split')).toBeNull()
    })

    it('tells the person when the browser does not let the page copy', async () => {
        publish()
        server.exportAnswer = envelope
        vi.stubGlobal('navigator', {
            ...navigator,
            clipboard: { writeText: async () => Promise.reject(new Error('denied')) }
        })
        await render('/projects/web/export')

        await press('Export')
        await press('Copy')
        expect(alert()).toBe('The browser did not let the page copy: select the text above and copy it.')
    })

    it('is not for someone who cannot see the configuration', async () => {
        server.permissions = ['project.create']
        await render('/projects/web/export', true)

        expect(container.textContent).toContain('cannot see its configuration, so they cannot export it')
        expect(container.textContent).toContain(
            'A project admin, or an owner or admin of the organization, can give you the builder role.'
        )
        // Not a dead end.
        expect(container.querySelector('nav[aria-label="Project"]')).not.toBeNull()
        expect(container.querySelector('form')).toBeNull()
        expect(sent('POST', '/projects/web/export')).toEqual([])
    })

    it('is for a builder of the project, whatever their role in the organization', async () => {
        publish()
        server.exportAnswer = envelope
        server.permissions = []
        server.projectPermissions = ['project.configure']
        await render('/projects/web/export')

        await press('Export')

        expect(sent('POST', '/projects/web/export')).toHaveLength(1)
    })

    it('says why when the role in the project cannot be read, and offers nothing', async () => {
        publish()
        server.accessProblem = {
            status: 500,
            body: { code: 'internal', detail: 'Down for a moment.' },
            // Every try of the read.
            times: 99
        }
        await render('/projects/web/export', true)

        expect(alert()).toContain('Down for a moment.')
        expect(container.querySelector('form')).toBeNull()
        expect(container.querySelector('nav[aria-label="Project"]')).not.toBeNull()

        server.accessProblem = null
        await press('Retry checking your roles')
        expect(container.querySelector('form')).not.toBeNull()
    })

    it('keeps the focus on a link of the project as the roles come', async () => {
        publish()
        server.accessProblem = {
            status: 500,
            body: { code: 'internal', detail: 'Down for a moment.' },
            times: 99
        }
        await render('/projects/web/export', true)
        const link = container.querySelector('nav[aria-label="Project"] a') as HTMLAnchorElement
        link.focus()

        server.accessProblem = null
        await press('Retry checking your roles')

        expect(container.querySelector('form')).not.toBeNull()
        expect(globalThis.document.activeElement).toBe(link)
    })

    it('says that the role is gone when an export is refused for it', async () => {
        publish()
        await render('/projects/web/export')
        server.permissions = []
        server.exportAnswer = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'Your roles cannot export it.' }
        }

        await press('Export')

        expect(container.textContent).toContain('Your roles no longer allow exporting this project.')
        expect(container.textContent).toContain('Your roles cannot export it.')
    })

    it('keeps what was chosen once the role is taken away, and says so', async () => {
        publish()
        await render('/projects/web/export')
        expect(container.querySelector('form')).not.toBeNull()

        server.permissions = []
        await act(async () => {
            await queries.refetchQueries()
        })
        await settle()

        expect(alert()).toContain('Your roles no longer allow exporting this project.')
        expect(container.querySelector('form')).not.toBeNull()
    })
})
