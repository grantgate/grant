// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Importing an export as a new project, against the scripted server (04 §17.2, 09 D-09.28).

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import {
    alert,
    button,
    connectionAt,
    container,
    draftAt,
    editor,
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

const envelope = { kind: 'grant.template', exportVersion: 1, grantVersion: '0.1.0', document: {} }

/** What the server says of the export above: a template with values to give and a deploy to read. */
const checked = (change: Record<string, unknown> = {}) => ({
    kind: 'grant.template',
    metadata: { id: 'web-app', name: 'Web app', version: '1.0.0', description: 'Ship a web app.' },
    docs: { summary: 'One button to production.' },
    project: { slug: 'template', name: 'Template' },
    placeholders: [
        {
            name: 'CONNECTION_GITHUB',
            type: 'connection',
            connectorKind: 'github',
            description: 'GitHub',
            uses: ['document.sources[repo]']
        },
        {
            name: 'REPO',
            type: 'value',
            description: 'Repository',
            example: 'acme/app',
            pattern: '^\\w+/\\w+$',
            multiple: false,
            optional: false,
            uses: ['document.x']
        },
        {
            name: 'REGION',
            type: 'value',
            description: '',
            options: ['eu', 'us'],
            default: 'eu',
            multiple: false,
            optional: false,
            uses: ['document.x']
        },
        {
            name: 'RUNNERS',
            type: 'value',
            description: 'Who deploys',
            format: 'email',
            multiple: true,
            optional: true,
            uses: ['document.x']
        },
        {
            name: 'NOTE',
            type: 'value',
            description: '',
            multiple: false,
            optional: true,
            uses: ['document.x']
        },
        {
            name: 'UNUSED',
            type: 'value',
            description: 'Never used',
            multiple: false,
            optional: false,
            uses: []
        },
        { name: 'SPARE_CONNECTION', type: 'connection', description: 'Never used', uses: [] }
    ],
    secrets: [{ name: 'DEPLOY_TOKEN', description: 'Deploy hook token' }],
    risks: {
        executors: [
            {
                action: 'deploy',
                label: 'Deploy',
                kind: 'github.workflow_dispatch',
                target: 'workflow deploy.yml',
                environments: ['production'],
                danger: true
            }
        ],
        hosts: ['cdn.acme.test'],
        runners: [{ action: 'deploy', roles: ['deployer'], users: ['${RUNNERS}'], groups: [] }],
        unconfirmed: [{ action: 'deploy', environment: 'production' }],
        hidingRules: [{ rule: 'quiet', hides: ['deploy'] }],
        webhooks: [{ channel: 'hook', secret: 'RELEASE_WEBHOOK_URL' }],
        remoteOptions: [
            { action: 'deploy', input: 'region', connection: '${CONNECTION_GITHUB}', path: '/regions' }
        ],
        approvers: [
            {
                scope: 'environment',
                id: 'production',
                roles: [],
                users: ['outsider@acme.test', '${RUNNERS}'],
                groups: []
            }
        ]
    },
    errors: [],
    warnings: [],
    ...change
})

const templateExport = {
    kind: 'grant.template',
    exportVersion: 1,
    grantVersion: '0.1.0',
    metadata: {
        id: 'container-web-app',
        name: 'Container web app',
        version: '1.0.0',
        description: 'An image your CI builds.',
        tags: ['container'],
        icon: 'container',
        requires: { connectors: ['github'], executorKinds: ['github.workflow_dispatch'] }
    },
    docs: {
        summary: 'Deploy to staging, then production.',
        readme: '## What you get\n\n- **Deploy** to `staging`.\n\n\n1. First\n2. Second'
    },
    placeholders: {},
    secrets: [],
    document: {}
}

import { readImportSearch } from './import.tsx'

const GITHUB = {
    kind: 'github',
    name: 'GitHub',
    version: '0.0.0',
    capabilities: ['scm', 'executor'],
    executorKinds: ['github.workflow_dispatch'],
    connection: null
}

const field = (label: string) =>
    container.querySelector(
        `[id="${[...container.querySelectorAll('label')].find((each) => each.textContent === label)?.htmlFor}"]`
    ) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
const source = () => container.querySelector('textarea[aria-label="The export"]') as HTMLTextAreaElement

async function choose(select: HTMLSelectElement, value: string) {
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
}

describe('the import search', () => {
    it('uses the export schema pattern for template ids', () => {
        expect(readImportSearch({ template: 'a' })).toEqual({ templateInvalid: 'a' })
        expect(readImportSearch({ template: 'Container-Web-App' })).toEqual({
            templateInvalid: 'Container-Web-App'
        })
        expect(readImportSearch({ template: 'container-web-app' })).toEqual({
            template: 'container-web-app'
        })
    })
})

describe('importing a project', () => {
    it('reads the repository a button dispatches to with the value typed so far, or the file’s default', async () => {
        const base = checked()
        const risks = base.risks as Record<string, any>
        risks.executors = [
            {
                action: 'deploy',
                label: 'Deploy',
                kind: 'github.workflow_dispatch',
                target: 'workflow deploy.yml in ${REPO}',
                repo: '${REPO}',
                environments: [],
                danger: false
            },
            {
                action: 'mirror',
                label: 'Mirror',
                kind: 'github.workflow_dispatch',
                target: 'workflow mirror.yml in ${REGION}',
                repo: '${REGION}',
                environments: [],
                danger: false
            },
            {
                // The workflow's own name holds the same text: only the trailing repository is filled.
                action: 'build',
                label: 'Build',
                kind: 'github.workflow_dispatch',
                target: 'workflow x-${REPO}.yml in ${REPO}',
                repo: '${REPO}',
                environments: [],
                danger: false
            },
            {
                action: 'fork',
                label: 'Fork',
                kind: 'github.workflow_dispatch',
                target: 'workflow fork.yml in acme/${REGION}',
                repo: 'acme/${REGION}',
                environments: [],
                danger: false
            },
            {
                action: 'ping',
                label: 'Ping',
                kind: 'http.request',
                target: 'POST https://hooks.acme.test/${REGION}',
                repo: null,
                environments: [],
                danger: false
            }
        ]
        // A webhook whose secret's name is a placeholder: the name given at import.
        risks.webhooks = [{ channel: 'given', secret: '${REGION}' }]
        server.importCheck = base
        await render('/import')
        await type(source(), JSON.stringify(envelope))
        await press('Check')

        expect(container.textContent).toContain('Channel given posts to the URL kept in secret eu.')
        // Not typed yet: the default fills its place; one with neither stays as written.
        expect(container.textContent).toContain('workflow deploy.yml in ${REPO}')
        expect(container.textContent).toContain('workflow mirror.yml in eu')
        // Inside other text, import binds nothing: the button uses what is written.
        expect(container.textContent).toContain('workflow fork.yml in acme/${REGION}')
        expect(container.textContent).toContain('POST https://hooks.acme.test/${REGION}')

        // What is typed is shown as typed, `$'` and all, as import will bind it.
        await type(field('REPO') as HTMLInputElement, " beta/shop$' ")
        expect(container.textContent).toContain("workflow deploy.yml in beta/shop$'")
        expect(container.textContent).toContain("workflow x-${REPO}.yml in beta/shop$'")
    })

    it('checks the export, takes values and a review, and opens the new project’s draft', async () => {
        server.importCheck = checked()
        server.renamedTo = 'shop'
        server.connections = [
            connectionAt({ id: 'c-github', status: 'ok' }),
            connectionAt({
                id: 'c-chat',
                kind: 'google_chat',
                kindName: 'Google Chat',
                name: 'Chat',
                status: 'ok'
            })
        ]
        const router = await render('/import')

        await type(source(), JSON.stringify(envelope))
        const inked = () => [...container.querySelectorAll('.btn--main')].map((each) => each.textContent)
        expect(inked()).toEqual(['Check'])
        await press('Check')
        // With something checked, creating it is what is next.
        expect(inked()).toEqual(['Create the project with this draft'])
        expect(sent('POST', '/import/check')[0]?.body).toEqual({ envelope })
        expect(container.textContent).toContain('Template Web app 1.0.0: Ship a web app.')
        expect(container.textContent).toContain('Secret DEPLOY_TOKEN: Deploy hook token')
        expect(container.textContent).toContain(
            'Deploy (dangerous): github.workflow_dispatch, workflow deploy.yml in production. Who may press it: role deployer.'
        )
        expect(container.textContent).toContain(
            'deploy runs in protected production without asking to confirm.'
        )
        expect(container.textContent).toContain('Rule quiet can hide deploy.')
        expect(container.textContent).toContain(
            'Channel hook posts to the URL kept in secret RELEASE_WEBHOOK_URL.'
        )
        expect(container.textContent).toContain('Who may approve environment production: outsider@acme.test.')
        expect(container.textContent).toContain(
            'Input region of deploy loads its options from /regions on the host of connection ${CONNECTION_GITHUB}.'
        )
        expect(container.textContent).toContain('Hosts it calls: cdn.acme.test.')
        // The pattern is a hint, never run.
        expect(container.textContent).toContain('Expected to match ^\\w+/\\w+$.')

        // The project is named from the file until the person names it; defaults are filled in.
        const [name, slug] = [...container.querySelectorAll('form input:not([type])')] as HTMLInputElement[]
        expect(name?.value).toBe('Template')
        expect((field('REGION') as HTMLSelectElement).value).toBe('eu')
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        // Only the organization's connections of the kind the placeholder asks for are offered.
        const repo = field('CONNECTION_GITHUB') as HTMLSelectElement
        expect([...repo.options].map((option) => option.textContent)).toEqual([
            'Leave for later',
            'GitHub (acme) (GitHub)'
        ])
        await choose(repo, 'c-github')
        await type(field('REPO') as HTMLInputElement, ' acme/shop\n')
        await type(field('RUNNERS') as HTMLTextAreaElement, 'a@acme.test\n\n b@acme.test ')
        await choose(field('REGION') as HTMLSelectElement, 'us')
        // The people a placeholder stands for, as typed, not its name.
        expect(container.textContent).toContain('Who may press it: role deployer, a@acme.test, b@acme.test.')
        // Nothing is asked, or listed to set later, for what the document never uses.
        expect(container.textContent).not.toContain('UNUSED')
        expect(container.textContent).not.toContain('SPARE_CONNECTION')

        expect(button('Create the project with this draft')?.disabled).toBe(true)
        const review = () =>
            container.querySelector('form > label input[type="checkbox"]') as HTMLInputElement
        await act(async () => review().click())
        expect(review().checked).toBe(true)
        // A value changed after the review changes what was read: it is read again.
        await type(field('RUNNERS') as HTMLTextAreaElement, 'a@acme.test\nb@acme.test\nc@acme.test')
        expect(review().checked).toBe(false)
        expect(button('Create the project with this draft')?.disabled).toBe(true)
        await type(field('RUNNERS') as HTMLTextAreaElement, 'a@acme.test\n\n b@acme.test ')
        await act(async () => review().click())
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(sent('POST', '/projects/import')[0]?.body).toEqual({
            envelope,
            project: { slug: 'shop', name: 'Shop' },
            bindings: {
                CONNECTION_GITHUB: 'c-github',
                REPO: 'acme/shop',
                REGION: 'us',
                RUNNERS: ['a@acme.test', 'b@acme.test'],
                NOTE: null
            },
            reviewedRisks: true
        })
        expect(router.state.location.pathname).toBe('/projects/shop')
        expect(container.textContent).toContain(
            'Imported Shop as a draft. Publishing it reports the connections still to bind. Add the secrets it names to the connections that use them: what needs a missing one fails. Review it, then publish it.'
        )
    })

    it('leaves a connection for later when the organization has none of its kind', async () => {
        server.importCheck = checked()
        server.connections = [
            connectionAt({
                id: 'c-chat',
                kind: 'google_chat',
                kindName: 'Google Chat',
                name: 'Chat',
                status: 'ok'
            })
        ]
        await render('/import')
        await type(source(), JSON.stringify(envelope))
        await press('Check')

        const repo = field('CONNECTION_GITHUB') as HTMLSelectElement

        expect([...repo.options].map((option) => option.textContent)).toEqual(['Leave for later'])
        expect(container.textContent).toContain(
            'This organization has no github connection yet: leave it for later.'
        )
        expect(container.textContent).toContain('The file holds only the names of these secrets.')
    })

    it('offers no connection that only some projects may use, and says why and what to do', async () => {
        server.importCheck = checked()
        server.connections = [
            connectionAt({ id: 'c-github', status: 'ok' }),
            connectionAt({ id: 'c-theirs', name: 'Theirs', status: 'ok', everyProject: false })
        ]
        await render('/import')
        await type(source(), JSON.stringify(envelope))
        await press('Check')

        const repo = field('CONNECTION_GITHUB') as HTMLSelectElement

        expect([...repo.options].map((option) => [option.textContent, option.disabled])).toEqual([
            ['Leave for later', false],
            ['GitHub (acme) (GitHub)', false],
            ['Theirs (GitHub): some projects only', true]
        ])
        expect(container.textContent).toContain(
            'A new project cannot use a connection that is for some projects only.'
        )
    })

    it('does not check an export containing a number that would be sent as null', async () => {
        await render('/import')
        await type(source(), '{"document":{"actions":[{"executor":{"config":{"value":-1e400}}}]}}')
        await press('Check')
        expect(alert()).toContain('outside the supported JSON range')
        expect(sent('POST', '/import/check')).toEqual([])
    })

    it('says what is wrong with text that is not JSON, without sending it', async () => {
        await render('/import')

        await type(source(), 'kind: grant.project')
        await press('Check')
        expect(alert()).toContain('The export is not JSON')
        expect(alert()).toContain('export the project or template as JSON')
        expect(sent('POST', '/import/check')).toEqual([])
    })

    it('lists the errors of an export that cannot be imported, and offers nothing to create', async () => {
        server.importCheck = checked({
            errors: [
                {
                    code: 'CFG-605',
                    severity: 'error',
                    path: 'document.actions[deploy].label',
                    pointer: [],
                    message: 'Not here'
                },
                { code: 'CFG-407', severity: 'error', path: '', pointer: [], message: 'Too large' }
            ],
            risks: null
        })
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        expect(container.textContent).toContain('This export cannot be imported as it is.')
        expect(container.textContent).toContain('document.actions[deploy].label')
        expect(container.textContent).toContain('(the export) Too large')
        expect(container.textContent).not.toContain('(document)')
        expect(container.querySelector('form')).toBeNull()
    })

    it('forgets a check once the text changes', async () => {
        server.importCheck = checked()
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        expect(container.querySelector('form')).not.toBeNull()
        await type(source(), JSON.stringify({ ...envelope, kind: 'grant.project' }))
        expect(container.querySelector('form')).toBeNull()
    })

    it('shows what the server refused, at each path', async () => {
        server.importCheck = checked()
        server.importProblem = {
            status: 422,
            body: {
                code: 'import.unbound',
                detail: 'Give every placeholder that needs one a value that fits it.',
                errors: [
                    {
                        code: 'CFG-604',
                        severity: 'error',
                        path: 'placeholders.REPO',
                        pointer: [],
                        message: 'Placeholder `REPO` is not bound'
                    }
                ]
            }
        }
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        await act(async () =>
            (container.querySelector('form input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(alert()).toContain('Give every placeholder that needs one a value')
        expect(container.textContent).toContain('placeholders.REPO')
    })

    it('reads a file chosen instead of pasted text', async () => {
        await render('/import')
        const input = container.querySelector('input[type="file"]') as HTMLInputElement
        const file = new File([JSON.stringify(envelope)], 'export.json', { type: 'application/json' })

        Object.defineProperty(input, 'files', { value: [file] })
        // As in a browser, it names the file chosen until it is cleared.
        let named = 'export.json'
        Object.defineProperty(input, 'value', {
            configurable: true,
            get: () => named,
            set: (to: string) => {
                named = to
            }
        })
        await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
        await settle()
        expect(JSON.parse(source().value)).toEqual(envelope)
        // Cleared, so that choosing the same file again, once mended, is read again.
        expect(input.value).toBe('')
    })

    it('tells someone who cannot write configuration that importing needs it', async () => {
        server.permissions = ['project.create']
        await render('/import')

        expect(container.textContent).toContain('can create projects but not write their configuration')
        expect(source()).toBeNull()
    })

    it('points at the slug when the server refuses it', async () => {
        server.importCheck = checked()
        server.importProblem = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'The slug is lowercase letters, digits and dashes (such as web-app), and the name is 1 to 60 characters on one line.',
                errors: [
                    {
                        pointer: '/project/slug',
                        path: 'project.slug',
                        code: 'invalid_format',
                        message: 'Invalid string'
                    }
                ]
            }
        }
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        await act(async () =>
            (container.querySelector('form input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(alert()).toContain('The slug is lowercase letters')
        // Said at the field, in the page's words: the server's own message and path are not listed.
        expect(field('Slug').getAttribute('aria-invalid')).toBe('true')
        expect(container.textContent).toContain('Start with a lowercase letter')
        expect(container.textContent).not.toContain('project.slug')
        expect(container.textContent).not.toContain('Invalid string')
    })

    it('offers a box per option when several may be chosen', async () => {
        server.importCheck = checked({
            placeholders: [
                {
                    name: 'APPROVERS',
                    type: 'value',
                    description: 'Who approves',
                    options: ['a@acme.test', 'b@acme.test'],
                    format: 'email',
                    multiple: true,
                    optional: false,
                    uses: ['document.actions[deploy].guards.approve.users[0]']
                }
            ]
        })
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        const boxes = [...container.querySelectorAll('fieldset input[type="checkbox"]')] as HTMLInputElement[]
        expect(boxes).toHaveLength(2)
        await act(async () => boxes[0]?.click())
        await act(async () => boxes[1]?.click())
        await act(async () =>
            (container.querySelector('form > label input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(sent('POST', '/projects/import')[0]?.body).toMatchObject({
            bindings: { APPROVERS: ['a@acme.test', 'b@acme.test'] }
        })
    })

    it('leaves a value at its default to the server, and marks the project lists stale', async () => {
        server.importCheck = checked()
        server.renamedTo = 'shop'
        await render('/import')
        // A list cached for the organization, which the new project belongs in.
        queries.setQueryData(['projects', 'o-9'], [])

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        const [name, slug] = [...container.querySelectorAll('form input:not([type])')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await type(field('REPO') as HTMLInputElement, 'acme/shop')
        await act(async () =>
            (container.querySelector('form > label input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        const [request] = sent('POST', '/projects/import')
        expect(request).toBeDefined()
        const { bindings } = (request as { body: { bindings: Record<string, unknown> } }).body
        expect(bindings).not.toHaveProperty('REGION')
        expect(bindings).toMatchObject({ REPO: 'acme/shop', RUNNERS: null, NOTE: null })
        expect(queries.getQueryState(['projects', 'o-9'])?.isInvalidated).toBe(true)
    })

    it('says so when a chosen file cannot be read', async () => {
        await render('/import')
        const input = container.querySelector('input[type="file"]') as HTMLInputElement
        const file = new File(['{}'], 'export.json', { type: 'application/json' })

        Object.defineProperty(file, 'text', { value: () => Promise.reject(new Error('The file was moved')) })
        Object.defineProperty(input, 'files', { value: [file] })
        await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
        await settle()
        expect(alert()).toContain('export.json could not be read: The file was moved')
        expect(alert()).toContain('Choose the file again')
    })

    /** Imports the export above under its own name, and arrives at the new project's draft. */
    async function imported() {
        server.importCheck = checked()
        server.renamedTo = 'template'
        // The draft the import made, unless someone has saved over it already.
        server.draft ??= draftAt(1, { project: { slug: 'template', name: 'Template' } })
        const router = await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        await act(async () =>
            (container.querySelector('form > label input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(router.state.location.pathname).toBe('/projects/template')

        return router
    }

    const unfit = {
        code: 'TPL-120',
        path: 'actions[deploy].executor.config.ref',
        message: 'Secrets cannot be used here.',
        severity: 'error'
    }
    const unsure = {
        code: 'executor.github.correlation_needs_context',
        path: 'actions[deploy].executor.config.includeGrantContext',
        message: 'Turn includeGrantContext on.',
        severity: 'warning'
    }

    it('shows beside its notice what the import found wrong with the draft', async () => {
        server.importFindings = { errors: [unfit], warnings: [unsure] }
        const router = await imported()
        const lists = [...container.querySelectorAll('h3')].map(
            (title) => `${title.textContent}: ${title.nextElementSibling?.textContent}`
        )

        expect(lists).toEqual([
            `To fix before publishing: ${unfit.path} ${unfit.message} (${unfit.code})`,
            `Warnings: ${unsure.path} ${unsure.message} (${unsure.code})`
        ])
        expect(container.textContent).toContain('Fix what publishing would refuse, then publish it.')
        expect(container.textContent).not.toContain('Review it, then publish it.')
        // Shown once, as the notice is.
        expect(router.state.location.state.findings).toBeUndefined()
    })

    it('asks only for a review when all it found are warnings', async () => {
        server.importFindings = { errors: [], warnings: [unsure] }
        await imported()

        expect(container.textContent).toContain('Review it, then publish it.')
        expect(container.textContent).toContain(unsure.message)
        expect(container.textContent).not.toContain('To fix before publishing')
    })

    it('shows it only beside the text it was found in', async () => {
        server.importFindings = { errors: [unfit], warnings: [unsure] }
        await imported()
        const found = editor().value

        await type(editor(), '{}')
        expect(container.textContent).not.toContain(unfit.message)
        expect(container.textContent).not.toContain(unsure.message)

        await type(editor(), found)
        expect(container.textContent).toContain(unfit.message)
    })

    it('does not show it beside another version of the draft', async () => {
        server.importFindings = { errors: [unfit], warnings: [unsure] }
        server.draft = draftAt(2, { project: { slug: 'template', name: 'Template' } })
        await imported()

        expect(editor().value).toContain('Template')
        expect(container.textContent).not.toContain(unfit.message)
        expect(container.textContent).not.toContain(unsure.message)
    })

    it('drops what the import found at the next thing done to the draft', async () => {
        server.importFindings = { errors: [unfit], warnings: [] }
        await imported()
        expect(container.textContent).toContain(unfit.message)

        await press('Check')
        expect(container.textContent).not.toContain(unfit.message)
    })

    it('renders the notes of an import as Markdown below the form', async () => {
        server.importCheck = checked({
            docs: { summary: 'One button to production.', readme: '## Notes\n\n- **Careful** now.' }
        })
        await render('/import')
        await type(source(), JSON.stringify(envelope))
        await press('Check')
        const notes = container.querySelector('[aria-label="Notes"]') as HTMLElement
        expect(notes.textContent).toContain('Notes')
        expect(notes.textContent).not.toContain('## Notes')
        expect(notes.querySelector('strong')?.textContent).toBe('Careful')
        expect(
            (container.querySelector('form') as HTMLFormElement).compareDocumentPosition(notes) &
                Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy()
    })

    it('starts a chosen template with its title, closed JSON, an automatic check and notes below the form', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked()
        server.connectorKinds = [GITHUB]
        server.connections = []
        await render('/import?template=container-web-app')
        await settle()
        expect(sent('GET', '/templates/container-web-app')).toHaveLength(1)
        expect(container.querySelector('h1')?.textContent).toBe('New project from Container web app')
        const details = container.querySelector('details')
        expect(details?.querySelector('summary')?.textContent).toBe('The template, as JSON')
        expect(details?.open).toBe(false)
        expect(JSON.parse(source().value)).toEqual(templateExport)
        expect(sent('POST', '/import/check')).toEqual([
            expect.objectContaining({ body: { envelope: templateExport } })
        ])
        expect(container.querySelector('form')).not.toBeNull()
        expect(button('Check')).toBeUndefined()
        expect(container.querySelector('input[type="file"]')).toBeNull()
        const notes = container.querySelector('[aria-label="Template notes"]') as HTMLElement
        const form = container.querySelector('form') as HTMLFormElement
        expect(notes.textContent).toContain('What you get')
        expect(notes.textContent).not.toContain('## What you get')
        expect(notes.querySelector('h4')?.textContent).toBe('What you get')
        expect(notes.querySelector('strong')?.textContent).toBe('Deploy')
        expect(notes.querySelector('code')?.textContent).toBe('staging')
        expect([...notes.querySelectorAll('ol li')].map((each) => each.textContent)).toEqual([
            'First',
            'Second'
        ])
        expect(form.compareDocumentPosition(notes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

        expect(container.textContent).toContain(
            'This organization has no GitHub connection yet: leave it for later.'
        )
        const connectionsLink = container.querySelector('a[href="/connections"]')
        expect(connectionsLink?.getAttribute('target')).toBe('_blank')
        expect(connectionsLink?.getAttribute('rel')).toContain('noopener')
    })

    it('keeps Check when the check itself fails', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = null
        await render('/import?template=container-web-app')
        await settle()
        expect(button('Check')).toBeDefined()
    })
    it('keeps Check when a template checks itself into errors', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked({
            errors: [
                { code: 'CFG-605', severity: 'error', path: 'document.x', pointer: [], message: 'Not here' }
            ],
            risks: null
        })
        await render('/import?template=container-web-app')
        await settle()
        expect(container.textContent).toContain('This export cannot be imported as it is.')
        expect(button('Check')).toBeDefined()
    })

    it('keeps Check for a changed JSON and for a failed template check', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked()
        await render('/import?template=container-web-app')
        await settle()
        expect(container.querySelector('form')).not.toBeNull()
        expect(button('Check')).toBeUndefined()
        await type(source(), JSON.stringify({ ...templateExport, document: { changed: true } }))
        expect(container.querySelector('form')).toBeNull()
        expect(button('Check')).toBeDefined()
        server.importCheck = checked({
            errors: [
                { code: 'CFG-605', severity: 'error', path: 'document.x', pointer: [], message: 'Not here' }
            ],
            risks: null
        })
        await press('Check')
        expect(container.textContent).toContain('This export cannot be imported as it is.')
        expect(button('Check')).toBeDefined()
    })

    it('says when a chosen template does not exist, and sends to the lists without pasting', async () => {
        await render('/import?template=missing')

        expect(container.querySelector('h1')?.textContent).toBe('Import a project')
        expect(container.textContent).toContain('Grant ships no template of this id')
        expect(container.querySelector('a[href="/projects"]')).not.toBeNull()
        expect(container.querySelector('a[href="/import"]')).not.toBeNull()
        expect(source()).toBeNull()
        expect(sent('POST', '/import/check')).toEqual([])
    })

    it('says why a template id is not one Grant ships, and points to Projects', async () => {
        await render('/import?template=Container-Web-App')

        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'Container-Web-App is not one Grant ships'
        )
        expect(container.querySelector('a[href="/projects"]')).not.toBeNull()
        expect(server.requests.some((request) => request.url.startsWith('/templates/'))).toBe(false)
    })

    it('keeps a heading for a template when the role cannot write configuration', async () => {
        server.permissions = ['project.create']
        await render('/import?template=container-web-app')

        expect(container.querySelector('h1')?.textContent).toBe('Import a project')
        expect(container.textContent).toContain('can create projects but not write their configuration')
    })

    it('asks again who is signed in when the template read is refused', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked()
        await render('/import?template=container-web-app')
        await settle()
        const meBefore = sent('GET', '/me').length
        server.templateProblem = {
            status: 409,
            body: { code: 'auth.session_changed', detail: 'Someone else signed in.' }
        }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['template'] })
        })
        await settle()

        expect(sent('GET', '/me').length).toBeGreaterThan(meBefore)
    })

    it('prefers the readme of the checked export over the template readme', async () => {
        server.templateExports['container-web-app'] = {
            ...templateExport,
            docs: { summary: 'Summary.', readme: '## Template readme' }
        }
        server.importCheck = checked({ docs: { summary: 'Summary.', readme: '## Checked readme' } })
        await render('/import?template=container-web-app')
        await settle()

        const notes = container.querySelector('[aria-label="Template notes"]') as HTMLElement
        expect(notes.textContent).toContain('Checked readme')
        expect(notes.textContent).not.toContain('Template readme')
    })

    it('keeps what was typed while a connection is missing, and links to Connections in a new tab', async () => {
        server.importCheck = checked()
        server.templateExports['container-web-app'] = templateExport
        server.connectorKinds = [GITHUB]
        server.connections = []
        await render('/import?template=container-web-app')
        await settle()

        expect(container.textContent).toContain(
            'This organization has no GitHub connection yet: leave it for later.'
        )
        const links = [...container.querySelectorAll('a[href="/connections"]')]
        expect(links.length).toBeGreaterThan(0)
        expect(links.every((link) => link.getAttribute('target') === '_blank')).toBe(true)

        const [name, slug] = [...container.querySelectorAll('form input:not([type])')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await type(field('REPO') as HTMLInputElement, 'acme/shop')
        await act(async () =>
            (container.querySelector('form > label input[type="checkbox"]') as HTMLInputElement).click()
        )

        server.connections = [connectionAt({ id: 'c-github', status: 'ok' })]
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['connections', 'o-1'] })
        })
        await settle()

        expect((field('REPO') as HTMLInputElement).value).toBe('acme/shop')
        expect(
            (container.querySelector('form > label input[type="checkbox"]') as HTMLInputElement).checked
        ).toBe(true)
        expect(
            [...(field('CONNECTION_GITHUB') as HTMLSelectElement).options].map((option) => option.textContent)
        ).toEqual(['Leave for later', 'GitHub (acme) (GitHub)'])
    })

    it('says when the connections could not be read for a template', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked()
        server.connectionsDown = true
        await render('/import?template=container-web-app')
        await settle()

        expect(container.textContent).toContain(
            "Grant could not read this organization's connections, so it cannot say whether the ones this template needs are there."
        )
        expect(container.textContent).not.toContain('add one before choosing it')
        expect(container.querySelector('form')).not.toBeNull()
        expect(container.textContent).toContain('CONNECTION_GITHUB')
        expect(container.textContent).not.toContain('connection yet: leave it for later')
        expect(container.textContent).not.toContain('Add one on the')
    })

    it('checks the new envelope when the template changes, and starts over when revisiting one', async () => {
        const other = {
            ...templateExport,
            metadata: { ...templateExport.metadata, id: 'worker-service', name: 'Worker service' }
        }
        server.templateExports['container-web-app'] = templateExport
        server.templateExports['worker-service'] = other
        server.importCheck = checked()
        const router = await render('/import?template=container-web-app')
        await settle()
        expect(sent('POST', '/import/check')).toHaveLength(1)
        await type(source(), '{"changed": true}')

        await act(async () => {
            await router.navigate({ to: '/import', search: { template: 'worker-service' } })
        })
        await settle()

        expect(sent('GET', '/templates/worker-service')).toHaveLength(1)
        expect(sent('POST', '/import/check')).toEqual([
            expect.objectContaining({ body: { envelope: templateExport } }),
            expect.objectContaining({ body: { envelope: other } })
        ])
        expect(JSON.parse(source().value)).toEqual(other)
        expect(container.querySelector('h1')?.textContent).toBe('New project from Worker service')
        expect(container.querySelector('form')).not.toBeNull()

        await act(async () => {
            await router.navigate({ to: '/import', search: {} })
        })
        await settle()
        expect(source().value).toBe('')

        await act(async () => {
            await router.navigate({ to: '/import', search: { template: 'container-web-app' } })
        })
        await settle()
        expect(JSON.parse(source().value)).toEqual(templateExport)
        expect(sent('POST', '/import/check')).toHaveLength(3)
        expect(container.querySelector('form')).not.toBeNull()
    })

    it('lets only the latest check commit when an earlier template check answers later', async () => {
        let releaseFirst = () => {}
        server.holdImportChecks = [
            new Promise<void>((resolve) => {
                releaseFirst = resolve
            })
        ]
        const other = {
            ...templateExport,
            metadata: { ...templateExport.metadata, id: 'worker-service', name: 'Worker service' }
        }
        server.templateExports['container-web-app'] = templateExport
        server.templateExports['worker-service'] = other
        server.importCheck = checked()
        const router = await render('/import?template=container-web-app')
        await settle()
        expect(sent('POST', '/import/check')).toHaveLength(1)

        await act(async () => {
            await router.navigate({ to: '/import', search: { template: 'worker-service' } })
        })
        await settle()
        expect(sent('POST', '/import/check')).toHaveLength(2)
        expect(container.querySelector('h1')?.textContent).toBe('New project from Worker service')
        expect(container.querySelector('form')).not.toBeNull()

        await act(async () => releaseFirst())
        await settle()
        expect(JSON.parse(source().value)).toEqual(other)
        expect(container.querySelector('h1')?.textContent).toBe('New project from Worker service')
        expect(container.querySelector('form')).not.toBeNull()
    })

    it('does not promise a file import in the invalid-template alert when the role cannot configure', async () => {
        server.permissions = ['project.create']
        await render('/import?template=Bad_Id')

        expect(alert()).toContain('Bad_Id is not one Grant ships')
        expect(alert()).not.toContain('or import a file below')
    })

    it('creates a new project from a template as a draft to review and publish', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked()
        await render('/import?template=container-web-app')
        await settle()
        await type(field('REPO') as HTMLInputElement, 'acme/shop')
        await act(async () =>
            (container.querySelector('form > label input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(sent('POST', '/projects/import')[0]?.body).toEqual(
            expect.objectContaining({ envelope: templateExport })
        )
        expect(container.textContent).toContain('Imported Template as a draft.')
        expect(container.textContent).toContain('Review it, then publish it.')
    })
})
