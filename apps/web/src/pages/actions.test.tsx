// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The list of a project's actions (04 §9) against a scripted server.
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { draftAt, press, render, scriptedPages, sent, server, settle } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const action = (id: string, label: string, over: Record<string, unknown> = {}) => ({
    id,
    label,
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: { workflow: `${id}.yml` } },
    ...over
})
const deploy = action('deploy', 'Deploy')
const rollback = action('rollback', 'Roll back', { style: 'danger' })
const elsewhere = {
    availability: { releaseTypes: ['release'], environments: [] },
    lock: { scope: 'release' }
}
const notify = action('notify', 'Tell the team', elsewhere)
const guarded = { ...starter, environments: [{ ...starter.environments[0], protected: true }] }
/** As the server holds them: each with its place. */
const placed = <Item extends object>(...actions: Item[]) => actions.map((each, order) => ({ ...each, order }))
const document_ = { ...guarded, actions: placed(deploy, rollback, notify) }
/** A kind that needs no connection, under a name and with a setting of its own. */
const kinds = [
    {
        kind: 'manual.checklist',
        name: 'Test workflow',
        settings: [{ key: 'workflow', label: 'Workflow', help: '', type: 'text' as const, required: true }]
    }
]
const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
const open = async (document: unknown = document_) => {
    server.localExecutors = kinds
    server.draft = draftAt(1, document)
    return render('/projects/web/configure/actions')
}

const rows = () => [...document.querySelectorAll('.actrow')]
const names = () => rows().map((row) => row.querySelector('h2')?.textContent)
const row = (label: string) =>
    rows().find((each) => each.querySelector('h2')?.textContent === label)?.textContent ?? ''
const icon = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const click = async (label: string) => {
    const target = icon(label)
    if (!target) throw new Error(`No button "${label}" in: ${document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const dialog = () => document.querySelector('dialog')
/** Presses the button of the dialog, which a row may have one of the same words. */
const inDialog = async (label: string) => {
    const target = [...(dialog()?.querySelectorAll('button') ?? [])].find(
        (each) => each.textContent === label
    )
    if (!target) throw new Error(`No button "${label}" in the dialog`)
    await act(async () => target.click())
    await settle()
}
const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { actions: { id: string }[] } } | undefined)?.document
        .actions

describe('the list of actions', () => {
    it('lists them in order, with where each runs, what runs and what comes first', async () => {
        await open()

        expect(names()).toEqual(['Deploy', 'Roll back', 'Tell the team'])
        expect(row('Deploy')).toContain(
            'On Production, protected runs Test workflow deploy.yml, after a confirm, a passkey and 1 approval.'
        )
        expect(row('Roll back')).toContain('after a typed confirm, a passkey and 1 approval.')
        expect(row('Tell the team')).toContain(
            'Without an environment, runs Test workflow notify.yml. Nobody has to confirm or approve.'
        )
    })

    it('says so when there is none', async () => {
        await open(starter)

        expect(document.body.textContent).toContain('No buttons yet')
        expect(rows()).toEqual([])
    })

    it('moves one, saves the list as shown and keeps the focus on the button pressed', async () => {
        await open()
        expect(icon('Move Deploy up')?.disabled).toBe(true)
        expect(icon('Move Tell the team down')?.disabled).toBe(true)

        await click('Move Roll back up')
        expect(names()).toEqual(['Roll back', 'Deploy', 'Tell the team'])
        expect(saved()?.map((each) => each.id)).toEqual(['rollback', 'deploy', 'notify'])
        expect(document.querySelector('[role="status"].sr-only')?.textContent).toBe(
            'Moved Roll back to position 1.'
        )
        // At the top now, so the other of the two is where the keyboard stays.
        expect(document.activeElement).toBe(icon('Move Roll back down'))

        await click('Move Roll back down')
        expect(names()).toEqual(['Deploy', 'Roll back', 'Tell the team'])
        expect(document.activeElement).toBe(icon('Move Roll back down'))
    })

    it('leaves nothing marked as changed once one is moved there and back', async () => {
        published(document_)
        await open()

        await click('Move Roll back up')
        expect(row('Roll back')).toContain('Changed')
        await click('Move Roll back down')

        expect(
            rows()
                .map((each) => each.textContent)
                .join()
        ).not.toContain('Changed')
        expect(saved()).toEqual(document_.actions)
    })

    it('names an environment that is chosen and not there, and does not say there is none', async () => {
        const lost = { availability: { releaseTypes: ['release'], environments: ['staging-eu'] } }
        await open({ ...document_, actions: placed({ ...deploy, ...lost }) })

        expect(row('Deploy')).toContain('On missing: staging-eu runs Test workflow deploy.yml.')
        expect(row('Deploy')).not.toMatch(/Without an environment|Nobody/)
    })

    it('says that a rule may ask for more, where one names the action', async () => {
        const warn = { id: 'late', name: 'Late', when: 'true', then: { warn: ['deploy', 'notify'] } }
        await open({ ...document_, rules: [warn] })

        expect(row('Deploy')).toContain('and 1 approval. A rule may ask for more.')
        expect(row('Tell the team')).toContain(
            'Nobody has to confirm or approve, though a rule may ask for it.'
        )
        expect(row('Roll back')).not.toContain('may ask')
    })

    it('copies one behind itself', async () => {
        await open()

        await click('Duplicate Deploy')
        expect(names()).toEqual(['Deploy', 'Deploy copy', 'Roll back', 'Tell the team'])
        expect(saved()?.[1]).toEqual({ ...deploy, order: 0, id: 'deploy-copy', label: 'Deploy copy' })
    })

    it('gives a copy no id of one published and since deleted, whose runs it would take over', async () => {
        published({ ...document_, actions: placed(deploy, { ...rollback, id: 'deploy-copy' }) })
        await open()

        await click('Duplicate Deploy')

        expect(saved()?.[1]?.id).toBe('deploy-copy-2')
    })

    it('touches nothing where the draft holds something else than a list of actions', async () => {
        await open({ ...document_, actions: [null, deploy] })

        expect(document.body.textContent).toContain('The actions in the draft are not a list')
        expect(document.body.textContent).not.toContain('No buttons yet')
        expect(rows()).toEqual([])
    })

    it('does not delete one that something names, and names what does', async () => {
        const named = {
            ...document_,
            rules: [{ id: 'patch', name: 'Patch releases', when: 'true', then: { recommend: 'deploy' } }]
        }
        await open(named)

        await click('Delete Deploy')
        expect(dialog()?.textContent).toContain('Something still names this action')
        expect(dialog()?.textContent).toContain('The rule Patch releases')
        expect([...(dialog()?.querySelectorAll('button') ?? [])].map((each) => each.textContent)).toEqual([
            'Close'
        ])

        await press('Close')
        expect(dialog()).toBeNull()
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('does not delete one while the rules cannot be read for whether one names it', async () => {
        await open({ ...document_, rules: [{ id: 'patch', when: 'true', then: { warn: 'deploy' } }] })

        await click('Delete Deploy')
        expect(dialog()?.textContent).toContain('Something may name this action')
        expect(dialog()?.textContent).toContain(
            'The rules cannot all be read, so something there may name it. Change what cannot be read first.'
        )
        expect([...(dialog()?.querySelectorAll('button') ?? [])].map((each) => each.textContent)).toEqual([
            'Close'
        ])
        expect(dialog()?.querySelector('a')?.getAttribute('href')).toBe('/projects/web')
    })

    it('names a rule with no name in the middle of a sentence', async () => {
        const rules = [{ when: 'true', then: { recommend: 'deploy' } }]
        await open({ ...document_, rules })

        await click('Delete Deploy')
        expect(dialog()?.textContent).toContain('The rule without a name')
    })

    it('names what is known to name it, and says that there may be more', async () => {
        const rules = [{ id: 'patch', name: 'Patch releases', when: 'true', then: { recommend: 'deploy' } }]
        await open({ ...document_, rules, cards: 'all' })

        await click('Delete Deploy')
        expect(dialog()?.textContent).toContain('Something still names this action')
        expect(dialog()?.textContent).toContain('The rule Patch releases')
        expect(dialog()?.textContent).toContain('The cards cannot all be read')
    })

    it('deletes one without an id, whatever cannot be read', async () => {
        const { id, ...unnamed } = deploy
        await open({ ...document_, rules: 'none', actions: placed(unnamed) })

        await click('Delete Deploy')
        expect(dialog()?.textContent).not.toContain('may name this action')
    })

    it('deletes one of two with one id, whatever cannot be read', async () => {
        const twin = { ...deploy, label: 'Deploy too' }
        await open({ ...document_, rules: 'none', actions: placed(deploy, twin) })

        await click('Delete Deploy too')
        expect(dialog()?.textContent).toContain('Another action has this id')
    })

    it('deletes one once that is confirmed, and says what goes with it', async () => {
        const telling = { ...deploy, notify: [{ events: ['run.finished'], channels: ['ship'] }] }
        await open({ ...document_, actions: [telling, rollback] })

        await click('Delete Deploy')
        expect(dialog()?.textContent).toContain('Delete “Deploy”?')
        expect(dialog()?.textContent).toContain('Its own notifications go with it.')
        await press('Cancel')
        expect(names()).toEqual(['Deploy', 'Roll back'])

        await click('Delete Deploy')
        await inDialog('Delete')
        expect(dialog()).toBeNull()
        expect(names()).toEqual(['Roll back'])
        expect(saved()?.map((each) => each.id)).toEqual(['rollback'])
    })

    it('deletes one of two that have one id, whatever names the id', async () => {
        const rules = [{ id: 'patch', name: 'Patch', when: 'true', then: { recommend: 'deploy' } }]
        const twin = { ...deploy, label: 'Deploy too' }
        await open({ ...document_, rules, actions: placed(deploy, twin) })

        await click('Delete Deploy too')
        expect(dialog()?.textContent).toContain('Another action has this id')
        await inDialog('Delete')

        expect(names()).toEqual(['Deploy'])
    })

    it('keeps the keyboard in the list once one is deleted', async () => {
        await open()

        await click('Delete Roll back')
        await inDialog('Delete')
        expect(document.activeElement).toBe(icon('Delete Tell the team'))

        await click('Delete Tell the team')
        await inDialog('Delete')
        expect(document.activeElement).toBe(icon('Delete Deploy'))

        await click('Delete Deploy')
        await inDialog('Delete')
        expect(document.activeElement).toBe(document.querySelector('h1'))
    })

    it('closes its dialog while it is still in the page, so that the focus can go back', async () => {
        const closed: boolean[] = []
        const close = HTMLDialogElement.prototype.close
        vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function (this: HTMLDialogElement) {
            closed.push(this.isConnected)
            close.call(this)
        })
        await open()

        await click('Delete Deploy')
        await press('Cancel')

        expect(closed).toEqual([true])
    })

    it('sends the address of the builder by itself on to the actions', async () => {
        server.localExecutors = kinds
        server.draft = draftAt(1, document_)

        const router = await render('/projects/web/configure')
        await settle()

        expect(router.state.location.pathname).toBe('/projects/web/configure/actions')
        expect(names()).toEqual(['Deploy', 'Roll back', 'Tell the team'])
    })

    it('marks what is new or changed since the publish, and how much each has to fix', async () => {
        published({ ...document_, actions: placed(deploy, { ...rollback, label: 'Undo' }) })
        const broken = action('notify', 'Tell the team', {
            ...elsewhere,
            availability: { releaseTypes: ['gone'], environments: [] }
        })
        await open({ ...document_, actions: placed(deploy, rollback, broken) })

        expect(row('Deploy')).not.toMatch(/Changed|New|to fix/)
        expect(row('Roll back')).toContain('Changed')
        expect(row('Tell the team')).toContain('New')
        expect(row('Tell the team')).toContain('1 to fix')
    })

    it('shows them with nothing to change for someone who may only look', async () => {
        server.permissions = []
        published(document_)
        server.localExecutors = kinds
        await render('/projects/web/configure/actions')

        expect(names()).toEqual(['Deploy', 'Roll back', 'Tell the team'])
        expect(document.querySelectorAll('.actrow button')).toHaveLength(0)
        expect(document.body.textContent).not.toContain('What an action does is changed')
    })

    it('lists them all the same when the kinds cannot be read, and reads them again when asked', async () => {
        server.kindsDown = true
        await open()

        expect(row('Deploy')).toContain('runs manual.checklist,')
        expect(document.body.textContent).toContain('The connector kinds could not be read.')

        server.kindsDown = false
        await press('Try again')
        expect(row('Deploy')).toContain('runs Test workflow deploy.yml')
    })

    it('has its place in the menu of the project', async () => {
        vi.stubGlobal('confirm', () => true)
        server.draft = draftAt(1, document_)
        await render('/projects/web/configure/actions', true)

        const link = [...document.querySelectorAll('nav[aria-label="Project"] a')].find(
            (each) => each.textContent === 'Actions'
        )
        expect(link?.getAttribute('aria-current')).toBe('page')
        expect(document.querySelector('nav[aria-label="Breadcrumb"]')?.textContent).toContain('Actions')
    })
})
