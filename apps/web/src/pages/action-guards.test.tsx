// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// Who can run an action and who can approve a run of it, on its page: what each field writes, and what holds in
// each environment.

import { LIMITS } from '@grantgate/config-model'
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import {
    draftAt,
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
const control = (words: string) =>
    group(words).querySelector('select, input') as HTMLInputElement & HTMLSelectElement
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
const choose = async (words: string, value: string) => {
    await act(async () => {
        const select = control(words)
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
const later = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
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
const NEEDED = 'Approvals needed'
const SELF = 'Not by whoever asked for it'
const COUNTS = 'An approval counts for'
/** The document whose action runs without an environment. */
const nowhere = (guards?: unknown) =>
    document_(guards, { availability: { releaseTypes: ['release'] }, lock: { scope: 'release' } })

const radio = (words: string) => role(APPROVE, words)
const chosen = () => group(APPROVE).querySelector('input:checked')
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

    const personBox = (words: string) =>
        group(words).querySelector('input[aria-label^="Add a person to"]') as HTMLInputElement
    const addButton = (words: string) =>
        [...group(words).querySelectorAll('button')].find((each) => each.textContent === 'Add') as HTMLElement
    const addPerson = async (words: string, address: string, enter = false) => {
        await act(async () => personBox(words).focus())
        await type(personBox(words), address)
        if (enter) {
            await act(async () => {
                personBox(words).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
            })
            await settle()
        } else await click(addButton(words))
    }
    const runUsers = () => (saved() as { run?: { users?: string[] } }).run?.users ?? []

    it('adds a person by a lowercased address, and puts the focus back in the box', async () => {
        await open()
        const box = personBox(RUN)

        await addPerson(RUN, 'Ann@Acme.TEST')

        expect(runUsers()).toEqual(['ann@acme.test'])
        expect(document.activeElement).toBe(box)
        expect(group(RUN).textContent).toContain('ann@acme.test')
        expect(group(RUN).textContent).toContain('They must also be a member of this organization')
        expect(group(RUN).textContent).toContain('verified email, without regard to case')
    })

    it('adds the person at Enter too', async () => {
        await open()

        await addPerson(RUN, 'bo@acme.test', true)

        expect(runUsers()).toEqual(['bo@acme.test'])
    })

    it.each([
        ['not an address', 'not an address', 'Enter an email address, such as name@example.com.'],
        ['already named', 'ANN@ACME.TEST', 'That person is already on the list.']
    ])('says %s and adds nobody', async (_, address, words) => {
        await open(document_({ run: listed(['deployer'], ['ann@acme.test']) }))

        await addPerson(RUN, address)

        expect(sent('PUT', '/draft')).toEqual([])
        expect(group(RUN).textContent).toContain(words)
    })

    it('says that a list is full at the limit', async () => {
        const many = Array.from({ length: LIMITS.users }, (_, at) => `p${at}@acme.test`)
        await open(document_({ run: listed(['deployer'], many) }))

        await addPerson(RUN, 'one-more@acme.test')

        expect(sent('PUT', '/draft')).toEqual([])
        expect(group(RUN).textContent).toContain(`A list names at most ${LIMITS.users} people.`)
    })

    it('refuses an export placeholder where an email is asked for', async () => {
        await open()
        await addPerson(RUN, '${DEPLOYER}')

        expect(sent('PUT', '/draft')).toEqual([])
        expect(group(RUN).textContent).toContain('Enter an email address, such as name@example.com.')
    })

    it('does not add a person from Enter while composing', async () => {
        await open()
        await act(async () => personBox(RUN).focus())
        await type(personBox(RUN), 'ann@acme.test')
        await act(async () =>
            personBox(RUN).dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })
            )
        )

        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('adds a person to the approvers list as well', async () => {
        await open(document_({ approve: listed([], ['cy@acme.test']) }))

        await addPerson(APPROVE, 'dee@acme.test')

        expect((saved() as { approve?: { users?: string[] } }).approve?.users).toEqual([
            'cy@acme.test',
            'dee@acme.test'
        ])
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

    it('does not say a run cannot go ahead where no approval is needed', async () => {
        await open({
            ...starter,
            environments: [{ id: 'dev', name: 'Development', color: 'cyan' }],
            actions: [
                action(
                    { approve: { groups: ['ops'] } },
                    { availability: { releaseTypes: ['release'], environments: ['dev'] } }
                )
            ]
        })

        expect(group(APPROVE).textContent).toContain(
            'Nobody can approve it. Tick a role, or remove the groups.'
        )
        expect(group(APPROVE).textContent).not.toContain('so a run cannot go ahead')
    })

    it('says that a run without an environment is stuck too', async () => {
        await open(nowhere({ approve: { groups: ['ops'] }, approvals: { required: 1 } }))

        expect(group(APPROVE).textContent).toContain('Nobody can approve it, so a run cannot go ahead.')
    })

    it('says that nobody can approve from an environment’s list of groups alone', async () => {
        await open(asking(1, { approvers: { groups: ['ops'] } }))

        expect(lines(APPROVE)).toContain(
            'Production: nobody, as its list names groups alone and groups do not count yet.'
        )
    })
})

/** A rule that asks for an approval of the action, where it applies. */
const asks = (appliesTo?: unknown) => ({
    ...document_(),
    rules: [{ id: 'r', name: 'R', when: 'true', appliesTo, then: { requireApproval: ['deploy'] } }]
})
const added = 'A rule may ask for an approval on Development, where none is needed.'

describe('how many have to approve', () => {
    it('says what holds in each environment, and why', async () => {
        await open()

        expect(control(NEEDED).value).toBe('')
        expect(control(NEEDED).selectedOptions[0]?.textContent).toBe('As the environment says')
        expect(lines(NEEDED)).toEqual([
            'Development: none.',
            'Production: 1, the least a protected environment takes.',
            'QA: 2, as the environment asks.'
        ])
    })

    it('writes the number chosen, and says only where more is asked', async () => {
        published(document_())
        await open()

        await choose(NEEDED, '1')

        expect(saved()).toEqual({ approvals: { required: 1 } })
        expect(lines(NEEDED)).toEqual(['QA: 2, as the environment asks.'])

        await choose(NEEDED, '')
        expect(saved()).toBeNull()
    })

    it.each([
        ['everywhere', undefined, true],
        ['where none is needed', { environments: ['dev'] }, true],
        ['only where one is needed already', { environments: ['production'] }, false],
        ['of another kind of release', { releaseTypes: ['ota'] }, false]
    ])('says whether a rule that asks %s may add one', async (_, appliesTo, adds) => {
        await open(asks(appliesTo))

        expect(lines(NEEDED).includes(added)).toBe(adds)
    })

    it('says what holds without an environment', async () => {
        await open(nowhere())
        expect(control(NEEDED).selectedOptions[0]?.textContent).toBe('Not set here')
        expect(lines(NEEDED)).toEqual(['Without an environment: none.'])
        expect(lines(COUNTS)).toEqual([])

        await choose(NEEDED, '2')

        expect(lines(NEEDED)).toEqual([])
        expect(lines(COUNTS)).toEqual(['Without an environment: 1 day.'])
    })

    it('says of a rule that it may add one to a run without an environment', async () => {
        await open({ ...asks(), actions: nowhere().actions })

        expect(lines(NEEDED)).toContain('A rule may ask for an approval where none is needed.')
    })

    it('shows what is written and cannot be chosen, and leaves it', async () => {
        await open(document_({ approvals: { required: 9 } }))

        expect(control(NEEDED).selectedOptions[0]?.textContent).toBe('As written: 9')
        expect(sent('PUT', '/draft')).toEqual([])
    })
})

describe('whether whoever asked can approve', () => {
    it('says what an unset choice comes to in each environment', async () => {
        await open()

        expect(control(SELF).selectedOptions[0]?.textContent).toBe('As the environment says')
        expect(lines(SELF)).toEqual([
            'Development: they cannot, as the environment says.',
            'Production: they cannot, as it is protected.',
            'QA: they cannot, as the environment says.'
        ])
    })

    it('says where a “no” here does not hold', async () => {
        await open(asking(0, { preventSelfApproval: false }))
        expect(lines(SELF)).toContain('Development: they can.')

        await choose(SELF, 'false')

        expect(saved()).toEqual({ approvals: { preventSelfApproval: false } })
        expect(lines(SELF)).toEqual([
            'Production: they still cannot, as it is protected.',
            'QA: they still cannot, as the environment says.'
        ])
    })

    it('is judged without an environment by what the action says', async () => {
        await open(nowhere())
        expect(group(SELF).textContent).toContain('Whoever asked for a run cannot approve it.')

        await choose(SELF, 'false')

        expect(group(SELF).textContent).toContain('Whoever asked for a run can approve it.')
    })
})

describe('how long an approval counts', () => {
    it('shows what holds where nothing is written, and writes what is typed', async () => {
        published(document_())
        await open(asking(1, { expiresAfter: '90m' }))
        expect(control(COUNTS).value).toBe('')
        expect(lines(COUNTS)).toEqual(['Production: 1 hour 30 minutes.', 'QA: 1 day.'])

        await type(control(COUNTS), '7d')
        await later()
        expect(saved()).toEqual({ approvals: { expiresAfter: '7d' } })
        expect(lines(COUNTS)).toEqual([])

        await type(control(COUNTS), '')
        await later()
        expect(saved()).toBeNull()
    })

    it('shows an empty text as it is written, to be taken out', async () => {
        await open(document_({ approvals: { expiresAfter: '' } }))
        expect(control(COUNTS).value).toBe('""')

        await type(control(COUNTS), '')
        await later()
        expect(saved()).toBeNull()
    })

    it('shows what is written and is no text, and leaves it', async () => {
        await open(document_({ approvals: { expiresAfter: 5 } }))

        expect(control(COUNTS).value).toBe('5')
        expect(lines(COUNTS)).toEqual([])
        expect(sent('PUT', '/draft')).toEqual([])
    })
})

describe('who can approve a run without an environment', () => {
    it('speaks of no environment', async () => {
        await open(nowhere())

        expect(radio('Not set here').checked).toBe(true)
        expect(group(APPROVE).textContent).toContain('So anyone who can approve in the project can.')
        expect(group(APPROVE).textContent).not.toContain('nvironment')
    })
})

describe('the guards on the page', () => {
    it('says what is not set here yet, and where it is', async () => {
        await open()

        expect(section().textContent).toContain('Groups are added in the JSON of the configuration.')
        expect(section().textContent).not.toContain('passkey, a reason')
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
                },
                {
                    code: 'CFG-713',
                    severity: 'warning',
                    path: 'x',
                    pointer: ['actions', 0, 'guards', 'approvals'],
                    message: 'Too few can approve.'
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
        expect(group(NEEDED).textContent).toContain('Too few can approve.')
        expect(shown.filter((each) => each.textContent?.includes('Too few can approve.'))).toHaveLength(1)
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

const CONFIRM = 'Confirmation'
const PASSKEY = 'Confirming with a passkey'
const REASON = 'A reason is needed'
const FREEZE = 'During a freeze'
const danger = (guards?: unknown) => document_(guards, { style: 'danger' })
/** The box whose label reads `words`. */
const box = (words: string) => group(words).querySelector('input') as HTMLInputElement

describe('how a press is confirmed', () => {
    it('says what an unset choice comes to in each environment', async () => {
        await open()

        expect(control(CONFIRM).selectedOptions[0]?.textContent).toBe('As the environment says')
        expect(lines(CONFIRM)).toEqual([
            'Development: no confirm.',
            'Production: a dialog, as it is protected.',
            'QA: no confirm.'
        ])
    })

    it('says that a danger button on a protected environment is typed for', async () => {
        await open(danger())

        expect(lines(CONFIRM)).toContain(
            'Production: typing “Production”, as it is protected and the button is a danger one.'
        )
    })

    it('writes the choice, and then says only where more is asked', async () => {
        published(document_())
        await open(danger())

        await choose(CONFIRM, 'dialog')
        expect(saved()).toEqual({ confirm: 'dialog' })
        expect(lines(CONFIRM)).toEqual([
            'Production: typing “Production”, as it is protected and the button is a danger one.'
        ])

        await choose(CONFIRM, '')
        expect(saved()).toBeNull()
    })

    it('says at the field that “none” does not hold where an environment is protected', async () => {
        await open(document_({ confirm: 'none' }))

        expect(lines(CONFIRM)).toEqual(['Production: a dialog, as it is protected.'])
        expect(group(CONFIRM).textContent).toContain('requires confirmation')
    })

    it.each([
        ['everywhere', undefined, ' on Development, Production and QA'],
        ['in some places', { environments: ['dev'] }, ' on Development'],
        ['of another kind of release', { releaseTypes: ['ota'] }, null]
    ])('says where a rule that warns %s may ask for typing', async (_, appliesTo, where) => {
        const rules = [{ id: 'r', name: 'R', when: 'true', appliesTo, then: { warn: ['deploy'] } }]
        await open({ ...document_(), rules })

        const said = lines(CONFIRM).filter((line) => line?.startsWith('A rule'))
        expect(said).toEqual(
            where === null ? [] : [`A rule that warns may ask for typing and a reason${where}.`]
        )
    })

    it('says nothing of such a rule where typing is asked already', async () => {
        const rules = [{ id: 'r', name: 'R', when: 'true', then: { warn: ['deploy'] } }]
        await open({ ...document_({ confirm: 'typed' }), rules })

        expect(lines(CONFIRM)).toEqual([])
    })

    it('shows what is written and is none of the choices', async () => {
        await open(document_({ confirm: 'twice' }))

        expect(control(CONFIRM).selectedOptions[0]?.textContent).toBe('As written: "twice"')
        expect(sent('PUT', '/draft')).toEqual([])
    })
})

describe('confirming with a passkey', () => {
    it('says where it is asked and why, and where a “no” here does not hold', async () => {
        await open(asking(0, {}))
        expect(control(PASSKEY).selectedOptions[0]?.textContent).toBe('As the environment says')
        expect(lines(PASSKEY)).toEqual([
            'Development: not asked.',
            'Production: asked, as it is protected.',
            'QA: not asked.'
        ])

        await choose(PASSKEY, 'false')

        expect(saved()).toEqual({ stepUp: false })
        expect(lines(PASSKEY)).toEqual(['Production: still asked, as it is protected.'])
    })

    it('says that an environment asks for it', async () => {
        await open({
            ...document_(),
            environments: [{ ...environments[0], policies: { stepUp: true } }, ...environments.slice(1)]
        })

        expect(lines(PASSKEY)).toContain('Development: asked, as the environment says.')
    })

    it('writes a yes, and takes it out again', async () => {
        published(document_())
        await open()

        await choose(PASSKEY, 'true')
        expect(saved()).toEqual({ stepUp: true })
        expect(lines(PASSKEY)).toEqual([])

        await choose(PASSKEY, '')
        expect(saved()).toBeNull()
    })

    it('says what holds without an environment', async () => {
        await open(nowhere())

        expect(control(PASSKEY).selectedOptions[0]?.textContent).toBe('Not set here')
        expect(lines(PASSKEY)).toEqual(['Without an environment: not asked.'])
        expect(lines(CONFIRM)).toEqual(['Without an environment: no confirm.'])

        await choose(CONFIRM, 'typed')

        expect(control(CONFIRM).selectedOptions[0]?.textContent).toBe('Typing the release’s tag')
        expect(lines(CONFIRM)).toEqual([])
        expect(lines(REASON)).toEqual([
            'Without an environment: asked for anyway, as a typed confirm takes one.'
        ])
    })
})

describe('whether a reason is needed', () => {
    it('writes the tick, and takes it out again', async () => {
        published(document_())
        await open()

        await click(box(REASON))
        expect(saved()).toEqual({ reasonRequired: true })

        await click(box(REASON))
        expect(saved()).toBeNull()
    })

    it('leaves a “no” that is published written', async () => {
        published(document_({ reasonRequired: false }))
        await open(document_({ reasonRequired: false }))

        await click(box(REASON))
        await click(box(REASON))

        expect(saved()).toEqual({ reasonRequired: false })
    })

    it('shows what is written and is neither on nor off', async () => {
        await open(document_({ reasonRequired: 'yes' }))

        expect(box(REASON).checked).toBe(false)
        expect(lines(REASON)).toEqual(['Written as "yes", which is neither on nor off.'])
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('says where a typed confirm asks for one anyway', async () => {
        await open(danger())

        expect(lines(REASON)).toEqual(['Production: asked for anyway, as a typed confirm takes one.'])

        await click(box(REASON))
        expect(lines(REASON)).toEqual([])
    })
})

describe('what a freeze does', () => {
    it('writes the choice, says that break glass holds like the other, and takes the default out', async () => {
        published(document_())
        await open()
        expect(control(FREEZE).value).toBe('block')
        expect(group(FREEZE).textContent).toContain(
            'Break glass is not in this version yet: for now both hold a run back.'
        )

        await choose(FREEZE, 'break_glass')
        expect(saved()).toEqual({ freeze: 'break_glass' })

        await choose(FREEZE, 'block')
        expect(saved()).toBeNull()
    })
})

describe('an action whose environments are gone from the draft', () => {
    it('is not told that it runs without one', async () => {
        const gone = { releaseTypes: ['release'], environments: ['gone'] }
        await open(document_(undefined, { availability: gone }))

        expect(radio('As each environment says').checked).toBe(true)
        for (const words of [NEEDED, SELF, CONFIRM, PASSKEY]) {
            expect(control(words).selectedOptions[0]?.textContent).toBe('As the environment says')
        }
        expect(control(CONFIRM).textContent).not.toContain('Typing the release’s tag')
        expect(section().textContent).not.toContain('Without an environment')
        expect(section().textContent).not.toContain('Whoever asked for a run')
    })
})

describe('what is wrong with a guard', () => {
    it('is shown as written where a freeze is null, and choosing mends it', async () => {
        await open(document_({ freeze: null }))
        expect(control(FREEZE).selectedOptions[0]?.textContent).toBe('As written: null')

        await choose(FREEZE, 'block')

        expect(saved()).toBeNull()
    })

    it('is tied to the box of the reason', async () => {
        await open(document_({ reasonRequired: 'yes' }))
        const tied = (box(REASON).getAttribute('aria-describedby') ?? '')
            .split(' ')
            .map((id) => document.getElementById(id)?.textContent)

        expect(box(REASON).getAttribute('aria-invalid')).toBe('true')
        expect(tied.join(' ')).toContain('Written as "yes"')
        expect(tied.join(' ')).toContain('Expected boolean')
    })

    it('draws nothing under that box where nothing is', async () => {
        await open()
        const under = [...(box(REASON).closest('.control')?.children ?? [])]

        expect(box(REASON).getAttribute('aria-invalid')).toBeNull()
        expect(under.filter((each) => !each.textContent)).toEqual([])
    })
})
