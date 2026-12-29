// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The setup checklist on a project's configuration page, from the server's answer (14 §7).

import { STAMP_GLYPHS } from '@grantgate/ui'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { SetupChecklistAnswer, SetupItem } from '../api.ts'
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
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const projectDocument = {
    actions: [
        { id: 'deploy-production', label: 'Deploy to production' },
        { id: 'deploy-staging', label: 'Deploy to staging' }
    ],
    environments: [
        { id: 'production', name: 'Production' },
        { id: 'staging', name: 'Staging' }
    ],
    releaseTypes: [{ id: 'image', name: 'Container image' }],
    sources: [{ id: 'repo', repo: 'acme/web' }],
    channels: [{ id: 'chat', target: 'Acme releases' }]
}

const allDone = (): SetupChecklistAnswer => ({
    configuration: { from: 'draft', unreadable: [], checked: true },
    items: [
        {
            key: 'environments',
            state: 'done',
            skippable: false,
            facts: { count: 1, names: ['Production'], refused: [] }
        }
    ]
})

const one = (key: SetupItem['key'], state: SetupItem['state'], facts: unknown, skippable = false) =>
    ({ key, state, skippable, facts }) as SetupItem

const mixed = (): SetupChecklistAnswer => ({
    configuration: { from: 'draft', unreadable: [], checked: true },
    items: [
        one(
            'source',
            'not_done',
            {
                count: 1,
                unhealthy: [{ id: 'repo', connection: 'GitHub (acme)', status: 'error' }],
                refused: [{ id: 'repo', codes: ['CFG-201', 'CFG-202'] }]
            },
            true
        ),
        one('environments', 'done', { count: 2, names: ['Production', 'Staging'], refused: [] }),
        one('release_types', 'done', {
            count: 1,
            names: ['Container image'],
            withoutSource: [],
            refused: []
        }),
        one('first_action', 'done', { count: 2, unhealthy: [], refused: [] }),
        one('workflow', 'not_known', {
            count: 2,
            problems: [{ action: 'deploy-production', reason: 'not_checked' }]
        }),
        one('channels', 'not_done', { count: 0, unhealthy: [], refused: [] }, true),
        one('access', 'not_done', {
            count: 2,
            nobodyRuns: ['deploy-production'],
            tooFewApprovers: [
                { action: 'deploy-production', environment: 'production', required: 1, eligible: 0 }
            ]
        }),
        one('publish', 'done', { revision: 2, errors: 0 }),
        one('first_release', 'not_done', { tag: null })
    ]
})

const completeWithUnknown = (): SetupChecklistAnswer => ({
    configuration: { from: 'draft', unreadable: [], checked: true },
    items: [
        one('source', 'not_done', { count: 0, unhealthy: [], refused: [] }, true),
        one('environments', 'done', { count: 1, names: ['Production'], refused: [] }),
        one('release_types', 'done', {
            count: 1,
            names: ['Container image'],
            withoutSource: [],
            refused: []
        }),
        one('first_action', 'done', { count: 1, unhealthy: [], refused: [] }),
        one('workflow', 'not_known', {
            count: 1,
            problems: [{ action: 'deploy-production', reason: 'not_checked' }]
        }),
        one('channels', 'not_done', { count: 0, unhealthy: [], refused: [] }, true),
        one('access', 'done', { count: 1, nobodyRuns: [], tooFewApprovers: [] }),
        one('publish', 'done', { revision: 2, errors: 0 }),
        one('first_release', 'done', { tag: 'v1.2.0' })
    ]
})

const row = (name: string) =>
    [...container.querySelectorAll('li')].find((item) => item.textContent?.includes(name)) as HTMLElement

const setupGets = () => sent('GET', '/setup-checklist').length

describe('the setup checklist', () => {
    it('shows steps, names, reasons and ways to what is done', async () => {
        server.permissions = []
        server.projectPermissions = ['project.configure', 'project.access.manage']
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = mixed()
        await render('/projects/web')

        expect(setupGets()).toBe(1)
        expect(server.requests.filter((request) => request.url.includes('check=workflow'))).toEqual([])
        expect(container.textContent).toContain('4 of 9 done')
        expect(container.textContent).toContain('Publishing would refuse 2 things here.')
        expect(container.textContent).not.toContain('CFG-201')
        expect(container.textContent).toContain('acme/web uses GitHub (acme), which is error.')
        expect(container.textContent).toContain(
            'Deploy to production: workflow files have not been checked yet.'
        )
        expect(container.textContent).toContain('No one can run: Deploy to production.')
        expect(container.textContent).toContain(
            'Needs 1 eligible approver for Deploy to production in Production (0 eligible).'
        )
        expect(container.querySelector('[aria-label="Setup checklist"]')?.textContent).not.toContain(
            'deploy-production'
        )
        expect(container.textContent).toContain('Published revision 2.')

        expect(button('Show the problems')).toBeDefined()
        expect(
            container.querySelector(
                'a[href="/projects/web/configure/actions/deploy-production?section=guards"]'
            )
        ).not.toBeNull()
        expect(container.querySelector('a[href="/projects/web/configure/actions"]')).not.toBeNull()
        expect(container.querySelector('a[href="/projects/web/access"]')).not.toBeNull()
        expect(container.querySelector('a[href="/projects/web/releases"]')).not.toBeNull()
        expect(container.querySelector('a[href="/connections"]')).not.toBeNull()
        expect(button('Check workflow files')).toBeDefined()
    })

    it('moves to the editor, the action Guards or the Publish button', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = mixed()
        await render('/projects/web')

        await press('Connect a source')
        expect(document.activeElement).toBe(editor())

        // Channels have a page of their own, as environments do.
        expect(container.querySelector('a[href="/projects/web/configure/channels"]')?.textContent).toBe(
            'Choose where cards go'
        )

        // Environments have a page of their own.
        expect(container.querySelector('a[href="/projects/web/configure/environments"]')?.textContent).toBe(
            'Define environments'
        )

        expect(
            container
                .querySelector('a[href="/projects/web/configure/actions/deploy-production?section=guards"]')
                ?.getAttribute('href')
        ).toBe('/projects/web/configure/actions/deploy-production?section=guards')

        // Release types have their own page: the step leads there.
        const described = [...container.querySelectorAll('a')].find(
            (link) => link.textContent === 'Describe your releases'
        )
        expect(described?.getAttribute('href')).toBe('/projects/web/configure/release-types')

        // The page's editor is found by id even when its label is another one.
        const pageEditor = editor()
        pageEditor.setAttribute('aria-label', 'Texte de configuration')
        pageEditor.blur()
        await press('Connect a source')
        expect(document.activeElement).toBe(pageEditor)

        // The checklist has its own Publish button; the page's Publish button is the one focused.
        await press('Publish')
        expect(document.activeElement).toBe(container.querySelector('#configuration-publish'))
    })

    it("moves to the page's problems or check by id, not by their words", async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = mixed()
        await render('/projects/web')

        const pageCheck = container.querySelector('#configuration-check') as HTMLButtonElement
        pageCheck.textContent = 'Vérifier'
        await press('Show the problems')
        expect(document.activeElement).toBe(pageCheck)

        server.check = {
            valid: false,
            errors: [{ code: 'CFG-203', severity: 'error', path: '', pointer: [], message: 'Not here' }],
            warnings: []
        }
        await act(async () => pageCheck.click())
        await settle()

        const problems = container.querySelector('#configuration-problems')
        expect(problems).not.toBeNull()
        await press('Show the problems')
        expect(document.activeElement).toBe(problems)
    })

    it('finds the button that opens a draft when there is no editor yet', async () => {
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-21T10:00:00.000Z',
            document: projectDocument
        }
        server.setupChecklist = {
            ...mixed(),
            configuration: { from: 'published', unreadable: [], checked: true }
        }
        await render('/projects/web')

        // Its own label is another one: the id is what the step finds.
        const opener = button('Edit in a draft') as HTMLButtonElement
        opener.textContent = 'Brouillon'
        await press('Connect a source')

        expect(document.activeElement).toBe(opener)
        // Names come from what is published when there is no draft.
        const access = row('Who can press and approve').textContent
        expect(access).toContain('Deploy to production')
        expect(access).toContain('Production')
        expect(access).not.toContain('deploy-production')
    })

    it('leads to the release type that nothing brings a release into', async () => {
        server.draft = draftAt(2, projectDocument)
        const answer = mixed()
        answer.items[2] = one('release_types', 'not_done', {
            count: 1,
            names: ['Container image'],
            withoutSource: ['image'],
            refused: []
        })
        server.setupChecklist = answer
        await render('/projects/web')

        expect(
            container.querySelector('a[href="/projects/web/configure/release-types/image"]')?.textContent
        ).toBe('Describe your releases')
    })

    it('offers the actions page when access names no action', async () => {
        server.draft = draftAt(2, projectDocument)
        server.projectPermissions = ['project.access.manage']
        server.setupChecklist = {
            configuration: { from: 'draft', unreadable: [], checked: true },
            items: [one('access', 'not_done', { count: 0, nobodyRuns: [], tooFewApprovers: [] })]
        }
        await render('/projects/web')

        expect(container.querySelector('a[href="/projects/web/configure/actions"]')).not.toBeNull()
        expect(
            container.querySelector(
                'a[href="/projects/web/configure/actions/deploy-production?section=guards"]'
            )
        ).toBeNull()
    })

    it('leaves out the Access page link for someone who may not manage it', async () => {
        server.draft = draftAt(2, projectDocument)
        server.projectPermissions = []
        server.setupChecklist = {
            configuration: { from: 'draft', unreadable: [], checked: true },
            items: [one('access', 'not_done', { count: 0, nobodyRuns: [], tooFewApprovers: [] })]
        }
        await render('/projects/web')

        expect(container.querySelector('a[href="/projects/web/access"]')).toBeNull()
    })

    it('checks workflow files only when asked, and shows the answer', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = completeWithUnknown()
        server.setupChecklistWorkflow = {
            ...completeWithUnknown(),
            items: completeWithUnknown().items.map((item) =>
                item.key === 'workflow'
                    ? one('workflow', 'not_done', {
                          count: 1,
                          problems: [
                              { action: 'deploy-production', reason: 'missing_inputs', missing: ['tag'] }
                          ]
                      })
                    : item
            )
        }
        await render('/projects/web')

        expect(container.textContent).toContain('Setup complete. The workflow files were not checked.')
        expect(server.requests.filter((request) => request.url.includes('check=workflow'))).toEqual([])
        await press('Check workflow files')

        const checked = server.requests.filter((request) => request.url.includes('check=workflow'))
        expect(checked).toHaveLength(1)
        expect(checked[0]?.url).toBe('/api/v1/projects/web/setup-checklist?check=workflow')
        expect(container.textContent).toContain(
            'Deploy to production: the workflow does not take every input the action sends (tag).'
        )
        expect(container.textContent).not.toContain('Setup complete. The workflow files were not checked.')
    })

    it('says Not set up for an optional step nobody began, and Not done for a required one', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = {
            ...completeWithUnknown(),
            items: [
                one('source', 'not_done', { count: 0, unhealthy: [], refused: [] }, true),
                one('channels', 'not_done', { count: 0, unhealthy: [], refused: [] }, true),
                one('first_action', 'not_done', { count: 0, unhealthy: [], refused: [] }),
                one('workflow', 'not_known', {
                    count: 1,
                    problems: [{ action: 'deploy-production', reason: 'not_checked' }]
                }),
                one('environments', 'done', { count: 1, names: ['Production'], refused: [] })
            ]
        }
        await render('/projects/web')

        expect(row('Connect a source').textContent).toContain('Not set up')
        expect(row('Choose where cards go').textContent).toContain('Not set up')
        expect(row('Create your first action').textContent).toContain('Not done')
        expect(row('Connect a source').textContent).not.toContain('Not done')
        // Not done is not the lock that means held back: an open mark, so the word says the rest.
        expect(row('Create your first action').querySelector('.stamp__mark path')?.getAttribute('d')).toBe(
            STAMP_GLYPHS.queue
        )
    })

    it('stays open while an optional step holds something that does not work', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = {
            ...completeWithUnknown(),
            items: completeWithUnknown().items.map((item) =>
                item.key === 'channels'
                    ? one(
                          'channels',
                          'not_done',
                          {
                              count: 1,
                              unhealthy: [{ id: 'chat', connection: 'Google Chat (acme)', status: 'error' }],
                              refused: []
                          },
                          true
                      )
                    : item
            )
        }
        await render('/projects/web')

        expect(container.textContent).toContain('Set up this project')
        expect(row('Choose where cards go').textContent).toContain('Not done')
        expect(container.textContent).not.toContain('Setup complete.')
    })

    it('collapses when only optional steps are left and the workflow is not known', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = completeWithUnknown()
        await render('/projects/web')

        expect(container.textContent).toContain('Setup complete. The workflow files were not checked.')
        expect(container.textContent).not.toContain('Set up this project')
        expect(button('Check workflow files')).toBeDefined()
        expect(button('Hide checklist')).toBeDefined()
    })

    it('keeps the workflow check in the one-line form when another step is unknown first', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = {
            ...completeWithUnknown(),
            items: completeWithUnknown().items.map((item) =>
                item.key === 'source' ? one('source', 'not_known', undefined, true) : item
            )
        }
        await render('/projects/web')

        expect(container.textContent).toContain('Setup complete. Connect a source is not known.')
        expect(container.textContent).toContain('Read from the draft configuration.')
        expect(button('Check workflow files')).toBeDefined()
    })

    it('says when the workflow check fails in the one-line form', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = completeWithUnknown()
        await render('/projects/web')
        server.setupChecklistProblem = {
            status: 429,
            body: { code: 'rate_limited', detail: 'Too many checklist reads. Wait a minute.' }
        }
        await press('Check workflow files')

        expect(alert()).toContain('Too many checklist reads')
        expect(button('Check workflow files')).toBeDefined()
    })

    it('keeps the full list and its caveats when the configuration was not checked or read', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = {
            ...completeWithUnknown(),
            configuration: { from: null, unreadable: ['draft'], checked: false }
        }
        window.localStorage.setItem('grant.setupChecklistHidden.o-1.web.u-owner', '1')
        await render('/projects/web')

        expect(container.textContent).toContain('Set up this project')
        expect(container.textContent).toContain('Could not read the draft configuration.')
        expect(container.textContent).toContain('Your checks are used up for this minute')
        window.localStorage.clear()
    })

    it('says the explicit workflow answer is old when the checklist answer changed', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = completeWithUnknown()
        server.setupChecklistWorkflow = {
            ...completeWithUnknown(),
            items: completeWithUnknown().items.map((item) =>
                item.key === 'workflow'
                    ? one('workflow', 'not_done', {
                          count: 1,
                          problems: [
                              { action: 'deploy-production', reason: 'missing_inputs', missing: ['tag'] }
                          ]
                      })
                    : item
            )
        }
        await render('/projects/web')
        await press('Check workflow files')
        expect(container.textContent).toContain('(tag)')

        server.setupChecklist = {
            ...completeWithUnknown(),
            configuration: { from: 'published', unreadable: [], checked: true }
        }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['setup-checklist', 'o-1', 'web', 'u-owner'] })
        })
        await settle()

        expect(container.textContent).toContain(
            'The configuration changed since. Check the workflow files again.'
        )
        expect(container.textContent).not.toContain('(tag)')
        expect(button('Check workflow files')).toBeDefined()
    })

    it('says so for another draft too, where the steps read the same', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = completeWithUnknown()
        server.setupChecklistWorkflow = {
            ...completeWithUnknown(),
            items: completeWithUnknown().items.map((item) =>
                item.key === 'workflow'
                    ? one('workflow', 'not_done', {
                          count: 1,
                          problems: [{ action: 'deploy-production', reason: 'not_found' }]
                      })
                    : item
            )
        }
        await render('/projects/web')
        await press('Check workflow files')
        expect(container.textContent).toContain('the workflow file was not found')

        // A tab that is looked at again reads the same: the answer stays.
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['setup-checklist', 'o-1', 'web', 'u-owner'] })
        })
        await settle()
        expect(container.textContent).toContain('the workflow file was not found')

        server.draft = draftAt(3, projectDocument)
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['draft', 'o-1', 'web'] })
        })
        await settle()
        expect(container.textContent).not.toContain('the workflow file was not found')
        expect(container.textContent).toContain(
            'The configuration changed since. Check the workflow files again.'
        )
    })

    it('does not stop at a disabled publish button but moves to the editor', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = mixed()
        await render('/projects/web')
        await type(editor(), '{"changed": true}')

        expect((container.querySelector('#configuration-publish') as HTMLButtonElement).disabled).toBe(true)
        await press('Publish')
        expect(document.activeElement).toBe(editor())
    })

    it('takes the names from the published document when the draft cannot be read', async () => {
        server.draft = draftAt(2, { not: 'a configuration' })
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-21T10:00:00.000Z',
            document: projectDocument
        }
        server.setupChecklist = {
            ...mixed(),
            configuration: { from: 'published', unreadable: ['draft'], checked: true }
        }
        await render('/projects/web')

        const access = row('Who can press and approve').textContent
        expect(access).toContain('Deploy to production')
        expect(access).toContain('Production')
        expect(access).not.toContain('deploy-production')
    })

    it('hides Setup complete for this browser, project and person', async () => {
        window.localStorage.clear()
        server.setupChecklist = allDone()
        await render('/projects/web')
        await press('Hide checklist')
        expect(container.querySelector('[aria-label="Setup checklist"]')).toBeNull()
        // This browser, this project, this person.
        expect(window.localStorage.getItem('grant.setupChecklistHidden.o-1.web.u-owner')).toBe('1')

        await render('/projects/web')
        expect(container.querySelector('[aria-label="Setup checklist"]')).toBeNull()
        window.localStorage.clear()
    })

    it('shows the checklist when this browser refuses to read storage', async () => {
        const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('Storage is blocked')
        })
        server.setupChecklist = allDone()
        await render('/projects/web')
        expect(container.querySelector('[aria-label="Setup checklist"]')).not.toBeNull()
        get.mockRestore()
        window.localStorage.clear()
    })

    it('still hides for this visit when this browser refuses storage', async () => {
        const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('Storage is blocked')
        })
        const errors: unknown[] = []
        const capture = (event: ErrorEvent) => errors.push(event.error ?? event.message)
        window.addEventListener('error', capture)
        server.setupChecklist = allDone()
        await render('/projects/web')
        await press('Hide checklist')
        window.removeEventListener('error', capture)
        expect(container.querySelector('[aria-label="Setup checklist"]')).toBeNull()
        expect(errors).toEqual([])
        set.mockRestore()
        window.localStorage.clear()
    })

    it('reads the answer again after a save and after a publish', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = mixed()
        await render('/projects/web')
        expect(setupGets()).toBe(1)

        server.setupChecklist = {
            ...mixed(),
            items: mixed().items.map((item) =>
                item.key === 'environments'
                    ? one('environments', 'done', { count: 1, names: ['Staging'], refused: [] })
                    : item
            )
        }
        await type(editor(), '{"changed": true}')
        await press('Save')
        expect(setupGets()).toBe(2)
        expect(container.textContent).toContain('1 environment: Staging.')

        server.setupChecklist = allDone()
        const publish = container.querySelector('#configuration-publish') as HTMLButtonElement
        await act(async () => publish.click())
        await settle()
        expect(setupGets()).toBe(3)
        expect(container.textContent).toContain('Setup complete.')
    })

    it('says what is used up and what could not be read', async () => {
        server.setupChecklist = {
            configuration: { from: null, unreadable: ['published'], checked: false },
            items: [
                one('source', 'not_known', undefined, true),
                one('first_action', 'not_done', { count: 0, unhealthy: [], refused: [] }),
                one('environments', 'not_known', undefined)
            ]
        }
        await render('/projects/web')

        expect(container.textContent).toContain('Could not read the published configuration.')
        expect(container.textContent).toContain(
            'Your checks are used up for this minute, so what publishing would refuse is not known.'
        )
        expect(container.textContent).toContain(
            'The configuration could not be read, so this step is not settled.'
        )
        expect(alert()).toBe('')
    })

    it('reads nothing for someone who may not configure the project', async () => {
        server.permissions = []
        server.projectPermissions = []
        await render('/projects/web')

        expect(setupGets()).toEqual(0)
        expect(container.querySelector('[aria-label="Setup checklist"]')).toBeNull()
    })

    it('says why the checklist could not be read, and tries again', async () => {
        server.setupChecklistProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Checklist is unavailable.' }
        }
        await render('/projects/web')
        expect(alert()).toContain('Checklist is unavailable.')
        server.setupChecklistProblem = null
        await press('Try again')
        expect(container.textContent).toContain('Setup complete.')
    })

    it('keeps the explicit workflow answer when a fresh read says the same', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = completeWithUnknown()
        server.setupChecklistWorkflow = {
            ...completeWithUnknown(),
            items: completeWithUnknown().items.map((item) =>
                item.key === 'workflow'
                    ? one('workflow', 'not_done', {
                          count: 1,
                          problems: [
                              { action: 'deploy-production', reason: 'missing_inputs', missing: ['tag'] }
                          ]
                      })
                    : item
            )
        }
        await render('/projects/web')
        await press('Check workflow files')
        expect(container.textContent).toContain('(tag)')
        expect(sent('GET', '/setup-checklist?check=workflow')).toHaveLength(1)

        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['setup-checklist', 'o-1', 'web', 'u-owner'] })
        })
        await settle()

        expect(container.textContent).toContain('(tag)')
        expect(container.textContent).not.toContain(
            'The configuration changed since. Check the workflow files again.'
        )
        expect(sent('GET', '/setup-checklist?check=workflow')).toHaveLength(1)
    })

    it('offers no Show the problems button in the author’s waiting view', async () => {
        server.draft = {
            ...draftAt(2, projectDocument),
            status: 'pending_approval',
            editors: ['u-owner']
        }
        server.setupChecklist = mixed()
        await render('/projects/web')

        expect(container.textContent).toContain('Withdraw to edit it')
        expect(button('Show the problems')).toBeUndefined()
    })

    it('still offers Show the problems to an approver with refused items', async () => {
        server.draft = {
            ...draftAt(2, projectDocument),
            status: 'pending_approval',
            editors: ['u-author']
        }
        server.setupChecklist = mixed()
        server.check = {
            valid: false,
            errors: [{ code: 'CFG-201', severity: 'error', path: '', pointer: [], message: 'No connection' }],
            warnings: []
        }
        await render('/projects/web')

        expect(container.querySelector('#configuration-problems')).not.toBeNull()
        expect(button('Show the problems')).toBeDefined()
    })

    it('shows the server reason in the one-line form when the workflow could not be checked', async () => {
        server.draft = draftAt(2, projectDocument)
        server.setupChecklist = {
            ...completeWithUnknown(),
            items: completeWithUnknown().items.map((item) =>
                item.key === 'workflow'
                    ? one('workflow', 'not_known', {
                          count: 1,
                          problems: [{ action: 'deploy-production', reason: 'rate_limited' }]
                      })
                    : item
            )
        }
        await render('/projects/web')

        expect(container.textContent).toContain(
            'Setup complete. Deploy to production: workflow files could not all be checked now.'
        )
        expect(container.textContent).not.toContain('Setup complete. The workflow files were not checked.')
        expect(button('Check workflow files')).toBeUndefined()
    })
})
