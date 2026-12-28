// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// Who can run an action and who can approve a run of it, on its page: what each field writes, and what holds in
// each environment.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { draftAt, render, scriptedPages, sent, server, settle } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const environments = [
    { id: 'dev', name: 'Development', color: 'cyan' },
    { id: 'production', name: 'Production', color: 'orange', protected: true },
    { id: 'qa', name: 'QA', color: 'teal', policies: { approvals: { required: 2 } } }
]
const action = (guards?: unknown, over: Record<string, unknown> = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['dev', 'production', 'qa'] },
    executor: { kind: 'manual.checklist', config: {} },
    ...(guards !== undefined && { guards }),
    ...over
})
const document_ = (guards?: unknown, over: Record<string, unknown> = {}) => ({
    ...starter,
    environments,
    actions: [action(guards, over)]
})
/** The document with the environment at `at` asking these of approvals. */
const asking = (at: number, approvals: unknown) => ({
    ...document_(),
    environments: environments.map((each, place) =>
        place === at ? { ...each, policies: { approvals } } : each
    )
})

const open = async (document: unknown = document_()) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/actions/deploy?section=guards')
    await settle()
}
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}

const section = () => document.getElementById('section-guards') as HTMLElement
/** The control under `words`: a group of ticks by its legend, else by its label. */
const group = (words: string) => {
    const found = [...section().querySelectorAll('legend, label')].find((each) => each.textContent === words)
    if (!found) throw new Error(`No "${words}" in: ${section().textContent}`)
    return found.closest('.control') as HTMLElement
}
const role = (words: string, name: string) => {
    const label = [...group(words).querySelectorAll('label')].find((each) => each.textContent === name)
    if (!label) throw new Error(`No role "${name}" under "${words}"`)
    return label.querySelector('input') as HTMLInputElement
}
const ticked = (words: string) =>
    [...group(words).querySelectorAll('label')]
        .filter((label) => label.querySelector('input:checked'))
        .map((label) => label.textContent)
const click = async (node: HTMLElement) => {
    await act(async () => node.click())
    await settle()
}
/** The guards of the action as last saved; null where none are written. */
const saved = () => {
    const body = sent('PUT', '/draft').at(-1)?.body as
        | { document: { actions: Array<{ guards?: unknown }> } }
        | undefined
    if (!body) throw new Error('Nothing was saved')
    return body.document.actions[0]?.guards ?? null
}
const lines = (words: string) =>
    [...group(words).querySelectorAll('.holds li')].map((each) => each.textContent)
const RUN = 'Who can run it'
const APPROVE = 'Who can approve it'

const radio = (words: string) => role(APPROVE, words)
const chosen = () => radio('As each environment says').closest('.control')?.querySelector('input:checked')
const mode = () => chosen()?.closest('label')?.textContent
const remove = (words: string, name: string) =>
    click(group(words).querySelector(`[aria-label="Remove ${name}"]`) as HTMLElement)
const listed = (roles: string[] = [], users: string[] = [], groups: string[] = []) => ({
    roles,
    users,
    groups
})

describe('who can run an action', () => {
    it('shows those who can where nothing is written, and writes nothing by being read', async () => {
        await open()

        expect(ticked(RUN)).toEqual(['Project admin', 'Deployer'])
        expect(group(RUN).textContent).toContain('this list narrows who of them can press this one')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('writes the roles ticked, and nothing again once they are as they were', async () => {
        published(document_())
        await open()

        await click(role(RUN, 'Approver'))
        expect(saved()).toEqual({ run: listed(['project_admin', 'deployer', 'approver']) })

        await click(role(RUN, 'Approver'))
        expect(saved()).toBeNull()
    })

    it('leaves a list that is published written as it is published', async () => {
        const live = { run: listed(['deployer', 'project_admin']) }
        published(document_(live))
        await open(document_(live))

        await click(role(RUN, 'Viewer'))
        await click(role(RUN, 'Viewer'))

        expect(saved()).toEqual(live)
    })

    it('says who can run it where nobody is named', async () => {
        await open()

        await click(role(RUN, 'Project admin'))
        await click(role(RUN, 'Deployer'))

        expect(saved()).toEqual({ run: listed() })
        expect(group(RUN).textContent).toContain(
            'Nobody is named, so it is as left out: deployers and project admins can run it.'
        )
    })

    it('lists the people and groups written, removes one, and says how a stuck button is freed', async () => {
        await open(document_({ run: listed([], ['ann@acme.test'], ['ops']) }))
        expect(group(RUN).textContent).toContain('Groups do not count yet.')

        await remove(RUN, 'ann@acme.test')
        expect(saved()).toEqual({ run: listed([], [], ['ops']) })
        expect(group(RUN).textContent).toContain(
            'Nobody can press this button. Tick a role, or remove the groups.'
        )

        await remove(RUN, 'the group ops')
        expect(saved()).toEqual({ run: listed() })
        expect(group(RUN).textContent).not.toContain('Groups do not count yet.')
    })

    it('does not put a removed person back where a name is written twice', async () => {
        published(document_({ run: listed(['deployer'], ['ann@acme.test', 'bo@acme.test']) }))
        await open(
            document_({ run: listed(['deployer'], ['ann@acme.test', 'ann@acme.test', 'bo@acme.test']) })
        )

        await remove(RUN, 'bo@acme.test')

        expect(saved()).toEqual({ run: listed(['deployer'], ['ann@acme.test', 'ann@acme.test']) })
    })

    it('shows a name written twice once, and removes each', async () => {
        await open(document_({ run: listed(['deployer'], ['ann@acme.test', 'ann@acme.test']) }))
        expect(group(RUN).querySelectorAll('[aria-label="Remove ann@acme.test"]')).toHaveLength(1)

        await remove(RUN, 'ann@acme.test')

        expect(saved()).toEqual({ run: listed(['deployer']) })
    })

    it('keeps the keyboard in the list as names are removed', async () => {
        await open(
            document_({ run: listed(['deployer'], ['ann@acme.test', 'bo@acme.test', 'cy@acme.test']) })
        )
        const at = () => document.activeElement?.getAttribute('aria-label')

        await remove(RUN, 'bo@acme.test')
        expect(at()).toBe('Remove cy@acme.test')

        await remove(RUN, 'cy@acme.test')
        expect(at()).toBe('Remove ann@acme.test')

        await remove(RUN, 'ann@acme.test')
        expect(document.activeElement).toBe(group(RUN).querySelector('input'))
    })

    it.each([
        ['roles that are no list', { roles: 'deployer' }],
        ['a name that is no text', { users: ['ann@acme.test', 7] }],
        ['a part it does not know', { teams: ['ops'] }]
    ])('leaves a list with %s, and says so', async (_, run) => {
        await open(document_({ run }))

        expect(section().textContent).toContain('Who can run it is not written as the builder can show')
        expect(section().textContent).not.toContain('Pressing a button takes')
    })
})

describe('who can approve an action', () => {
    const listedThere = asking(1, { approvers: { users: ['cy@acme.test'] } })

    it('says where nothing is written whose lists hold, environment by environment', async () => {
        await open(listedThere)

        expect(mode()).toBe('As each environment says')
        expect(lines(APPROVE)).toEqual([
            'Development: anyone who can approve in the project.',
            'Production: cy@acme.test.',
            'QA: anyone who can approve in the project.'
        ])
    })

    it('writes anyone, a list of its own, or nothing, as chosen', async () => {
        published(document_())
        await open(listedThere)

        await click(radio('Anyone who can approve in the project'))
        expect(saved()).toEqual({ approve: listed() })
        expect(group(APPROVE).textContent).toContain('The environments’ own lists are not used.')

        await click(radio('As each environment says'))
        expect(saved()).toBeNull()

        await click(radio('Only these'))
        expect(group(APPROVE).textContent).toContain('Tick who can: until then each environment says.')
        expect(saved()).toBeNull()

        await click(role(APPROVE, 'Approver'))
        expect(saved()).toEqual({ approve: listed(['approver']) })
        expect(lines(APPROVE)).toEqual([])
    })

    it.each([
        ['a published list', listed(['approver'])],
        ['a published empty list', listed()]
    ])('takes %s out once the last is unticked', async (_, live) => {
        published(document_({ approve: live }))
        await open(document_({ approve: live }))
        if (!live.roles.length) {
            await click(radio('Only these'))
            await click(role(APPROVE, 'Approver'))
        }

        await click(role(APPROVE, 'Approver'))

        expect(saved()).toBeNull()
        expect(mode()).toBe('Only these')
    })

    it('leaves a published empty list that was not changed', async () => {
        published(document_({ approve: listed() }))
        await open(document_({ approve: listed() }))
        expect(mode()).toBe('Anyone who can approve in the project')

        await click(radio('Only these'))
        expect(group(APPROVE).textContent).toContain(
            'Tick who can: until then anyone who can approve in the project can.'
        )
        await click(radio('Anyone who can approve in the project'))

        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('says which runs are stuck where the action’s list names groups alone, and the way out', async () => {
        await open(document_({ approve: { groups: ['ops'] } }))

        expect(mode()).toBe('Only these')
        expect(group(APPROVE).textContent).toContain(
            'Nobody can approve it, so a run on Production and QA cannot go ahead. Tick a role, or remove the groups.'
        )
    })

    it('says that a run without an environment is stuck too', async () => {
        await open(
            document_(
                { approve: { groups: ['ops'] }, approvals: { required: 1 } },
                { availability: { releaseTypes: ['release'] }, lock: { scope: 'release' } }
            )
        )

        expect(group(APPROVE).textContent).toContain('Nobody can approve it, so a run cannot go ahead.')
    })

    it('says that nobody can approve from an environment’s list of groups alone', async () => {
        await open(asking(1, { approvers: { groups: ['ops'] } }))

        expect(lines(APPROVE)).toContain(
            'Production: nobody, as its list names groups alone and groups do not count yet.'
        )
    })
})

describe('the guards on the page', () => {
    it('says what is not set here yet, and where it is', async () => {
        await open()

        expect(section().textContent).toContain('how many approve')
        const link = [...section().querySelectorAll('a')].find(
            (each) => each.textContent === 'the JSON of the configuration'
        )
        expect(link?.getAttribute('href')).toBe('/projects/web')
    })

    it('says what a check found at its field, and once', async () => {
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                {
                    code: 'CFG-700',
                    severity: 'warning',
                    path: 'x',
                    pointer: ['actions', 0, 'guards', 'run'],
                    message: 'Nobody can run it.'
                }
            ]
        }
        await open()
        const press = [...document.querySelectorAll('button')].find((each) => each.textContent === 'Check')
        await click(press as HTMLElement)

        // A narrow screen, which has no form, lists what is wrong apart.
        const shown = [...section().querySelectorAll('p.fault')].filter(
            (each) => !each.closest('.phone-only')
        )
        expect(shown.filter((each) => each.textContent?.includes('Nobody can run it.'))).toHaveLength(1)
        expect(group(RUN).textContent).toContain('Nobody can run it.')
    })

    it('leaves guards that are not written as they can be shown, and says so', async () => {
        await open(document_('open'))

        expect(section().textContent).toContain('not written as the builder can show')
        expect(section().querySelectorAll('input, select')).toHaveLength(0)
    })

    it('is read and not changed by who may not edit', async () => {
        server.permissions = []
        const document = document_({ run: { roles: ['deployer'], users: ['ann@acme.test'] } })
        published(document)
        await open(document)

        expect(ticked(RUN)).toEqual(['Deployer'])
        expect(role(RUN, 'Deployer').closest('fieldset:disabled')).not.toBeNull()
        const out = group(RUN).querySelector('[aria-label="Remove ann@acme.test"]')
        expect(out?.closest('fieldset:disabled')).not.toBeNull()
        expect(section().textContent).not.toContain('the JSON of the configuration')
    })
})
