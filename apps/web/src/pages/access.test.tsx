// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A project's Access page: who holds roles, and what the server and the reader's roles allow.

import { onlineManager } from '@tanstack/react-query'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MemberView, ProjectAccessView } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import { PROJECT_ACCESS } from '../project-access.ts'
import {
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

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))
vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

scriptedPages()

beforeEach(async () => {
    await chooseLocale('en', false)
    passkey.signIn.mockClear()
})

afterEach(async () => {
    onlineManager.setOnline(true)
    await chooseLocale('en', false)
})

const owner: MemberView = {
    id: 'm-1',
    userId: 'u-owner',
    name: 'Alice Moreau',
    email: 'alice@acme.test',
    role: 'owner'
}
const kim: MemberView = {
    id: 'm-2',
    userId: 'u-kim',
    name: 'Kim Duarte',
    email: 'kim@acme.test',
    role: 'member'
}
const people: Record<string, { name: string; email: string }> = {
    'u-owner': { name: 'Alice Moreau', email: 'alice@acme.test' },
    'u-kim': { name: 'Kim Duarte', email: 'kim@acme.test' },
    'u-naree': { name: 'Naree Suksan', email: 'naree@acme.test' },
    'u-priya': { name: 'Priya Raman', email: 'priya@acme.test' }
}
const managed = () => {
    server.permissions = ['project.create']
    server.projectPermissions = ['project.access.manage']
}
const person = (
    userId: string,
    roles: ProjectAccessView['roles'],
    more: Partial<ProjectAccessView> = {}
): ProjectAccessView => ({
    userId,
    name: people[userId]?.name ?? null,
    email: people[userId]?.email ?? null,
    roles,
    expiresAt: null,
    grantedBy: 'u-owner',
    grantedByName: 'Alice Moreau',
    grantedAt: '2026-12-10T10:00:00.000Z',
    ...more
})
const text = () => container.textContent ?? ''
const button = (label: string) =>
    [...container.querySelectorAll('button')].find((each) => each.textContent === label)

const dialog = () => container.querySelector('dialog') as HTMLDialogElement | null
const dialogText = () => dialog()?.textContent ?? ''
const listed = () => [...container.querySelectorAll('tbody tr')].map((row) => row.textContent ?? '')

const choosePerson = async (userId: string) => {
    const select = dialog()?.querySelector('select') as HTMLSelectElement

    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, userId)
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}

const tick = async (role: string) => {
    const label = [...(dialog()?.querySelectorAll('label') ?? [])].find((each) =>
        each.textContent?.startsWith(role)
    )
    const box = label?.querySelector('input') as HTMLInputElement

    await act(async () => box.click())
    await settle()
}

const ends = () => {
    const fields = [...(dialog()?.querySelectorAll('fieldset') ?? [])]
    return fields[fields.length - 1] as HTMLFieldSetElement
}
const noEndBox = () => ends().querySelector('input[type="checkbox"]') as HTMLInputElement
const endField = () => dialog()?.querySelector('input[type="datetime-local"]') as HTMLInputElement
const emailField = () => dialog()?.querySelector('input[type="email"]') as HTMLInputElement

const localValue = (at: number) => {
    const date = new Date(at)
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

const shownAt = (iso: string) =>
    new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))

describe('the access page', () => {
    it('says who holds which roles, until what time, and who gave them, without a member list', async () => {
        managed()
        server.members = []
        server.projectAccess = [
            person('u-kim', ['approver'], {
                expiresAt: '2027-01-05T10:00:00.000Z',
                grantedBy: 'u-owner'
            })
        ]
        await render('/projects/web/access')
        expect(container.querySelector('h1')?.textContent).toBe('Access')
        expect(text()).toContain("Owners and admins of the organization have a Project admin's rights here")
        expect(text()).toContain('Changes here apply at once.')
        expect(text()).toContain('Kim Duarte')
        expect(text()).toContain('kim@acme.test')
        expect(text()).toContain('Approver')
        expect(text()).toContain('Alice Moreau')
        const until = container.querySelectorAll('tbody tr')[0]?.querySelectorAll('td')[1]?.textContent ?? ''
        expect(until).toMatch(/\d{1,2}:\d{2}/)
        expect(server.requests.some(({ url }) => url === '/api/v1/org/members')).toBe(false)
    })

    it('says when no one holds a role', async () => {
        managed()
        server.projectAccess = []
        await render('/projects/web/access')
        expect(text()).toContain('No one holds a project role here yet.')
    })

    it('explains what the reader may not do', async () => {
        server.permissions = []
        server.projectPermissions = []
        await render('/projects/web/access')
        expect(container.querySelector('h1')?.textContent).toBe('Access')
        expect(text()).toContain('Only project admins of this project and the organization')
    })

    it('says it is reading what the reader may do', async () => {
        server.holdAccessGet = new Promise(() => {})
        await render('/projects/web/access')
        expect(text()).toContain('Reading what you may do here…')
    })

    it('says a failed permission read and offers to read again', async () => {
        server.accessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Roles are down.' },
            times: 99
        }
        await render('/projects/web/access')
        expect(text()).toContain('Roles are down.')
        expect(button('Read again')).toBeDefined()
    })

    it('says a failed read and offers to read again', async () => {
        managed()
        server.projectAccessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Access is down.' },
            times: 99
        }
        await render('/projects/web/access')
        expect(text()).toContain('Access is down.')
        expect(button('Read again')).toBeDefined()
    })

    it('says the browser is offline while the list waits', async () => {
        managed()
        onlineManager.setOnline(false)
        await render('/projects/web/access')
        expect(text()).toContain('This browser is offline.')
    })

    it('draws one main and puts the heading in it', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['viewer'])]
        await render('/projects/web/access')
        expect(container.querySelectorAll('main')).toHaveLength(1)
        expect(container.querySelector('main h1.title')?.textContent).toBe('Access')
    })

    it('names someone gone by the phrase and their id, and a gone grantor the same way', async () => {
        managed()
        server.projectAccess = [
            person('u-gone', ['viewer'], {
                name: null,
                email: null,
                grantedBy: 'u-grantor-gone',
                grantedByName: null
            })
        ]
        await render('/projects/web/access')
        expect(text()).toContain('someone who is no longer here')
        expect(container.querySelector('code')?.textContent).toBeTruthy()
        const row = container.querySelector('tbody tr')
        expect(row?.querySelector('th code')?.textContent).toBe('u-gone')
        expect([...(row?.querySelectorAll('td') ?? [])].map((cell) => cell.textContent).join(' ')).toContain(
            'u-grantor-gone'
        )
    })

    it('gives roles from the member list, with what each lets them do', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        expect(dialogText()).toContain('Can configure and publish this project')
        await choosePerson('u-kim')
        await tick('Approver')
        await press('Give roles')
        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['approver'],
            expiresAt: null,
            onlyNew: true
        })
        expect(listed().join(' ')).toContain('Kim Duarte')
        expect(listed().join(' ')).toContain('Approver')
        expect(listed().join(' ')).toContain('Alice Moreau')
        expect(dialog()).toBeNull()
        expect(document.activeElement?.textContent).toBe('Change roles Kim Duarte')
    })

    it('gives roles until a chosen day', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        await choosePerson('u-kim')
        await tick('Builder')
        await act(async () => noEndBox().click())
        const at = Date.now() + 10 * 24 * 60 * 60 * 1000
        await type(endField(), localValue(at))
        await press('Give roles')
        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['builder'],
            expiresAt: new Date(localValue(at)).toISOString(),
            onlyNew: true
        })
    })

    it('asks for a role before it gives any', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        await choosePerson('u-kim')
        await press('Give roles')
        expect(dialogText()).toContain('Tick at least one role.')
        expect(sent('PUT', '/access/u-kim')).toHaveLength(0)
    })

    it('refuses an end past 30 days before it sends', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        await choosePerson('u-kim')
        await tick('Builder')
        await act(async () => noEndBox().click())
        await type(endField(), localValue(Date.now() + 40 * 24 * 60 * 60 * 1000))
        await press('Give roles')
        expect(dialogText()).toContain('Choose an end between now and 30 days from now.')
        expect(sent('PUT', '/access/u-kim')).toHaveLength(0)
    })

    it('finds a member by email where the reader may not list the members, then gives roles', async () => {
        managed()
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        expect(dialogText()).not.toContain('User id')
        expect(dialogText()).toContain('Type an email address to find the person')
        await type(emailField(), 'kim@acme.test')
        await press('Find person')
        expect(dialogText()).toContain('Kim Duarte')
        expect(dialogText()).toContain('kim@acme.test')
        expect(dialogText()).not.toContain('Tick at least one role.')
        await tick('Approver')
        await press('Give roles')
        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['approver'],
            expiresAt: null,
            onlyNew: true
        })
        expect(server.requests.some(({ url }) => url === '/api/v1/org/members')).toBe(false)
    })

    it('says the server’s answer when no member has that email, and offers no roles', async () => {
        managed()
        server.members = [owner]
        await render('/projects/web/access')
        await press('Add people')
        await type(emailField(), 'nobody@acme.test')
        await press('Find person')
        expect(dialogText()).toContain('No member of this organization has that email address.')
        expect(dialogText()).toContain('Ask an owner or admin of the organization to invite them.')
        expect(dialogText()).not.toContain('Roles in this project')
        expect(sent('PUT', '/access/nobody')).toHaveLength(0)
    })

    it('asks for an email address before it looks one up', async () => {
        managed()
        server.members = [owner]
        await render('/projects/web/access')
        await press('Add people')
        await press('Find person')
        expect(dialogText()).toContain('Type an email address.')
        expect(server.requests.some(({ url }) => url.includes('/access/people'))).toBe(false)
    })

    it('says when the person found already holds roles here', async () => {
        managed()
        server.members = [owner, kim]
        server.projectAccess = [person('u-kim', ['approver'])]
        await render('/projects/web/access')
        await press('Add people')
        await type(emailField(), 'kim@acme.test')
        await press('Find person')
        expect(dialogText()).toContain('They already hold roles here. Change their roles from the list.')
        expect(button('Give roles')?.disabled).toBe(true)
        expect(sent('PUT', '/access/u-kim')).toHaveLength(0)
    })

    it('falls back to email when the member list cannot be read', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.membersStatus = 500
        server.projectAccess = []
        await render('/projects/web/access')
        expect(text()).toContain('The member list could not be read.')
        await press('Add people')
        expect(dialogText()).toContain("The organization's members could not be read.")
        await type(emailField(), 'kim@acme.test')
        await press('Find person')
        await tick('Viewer')
        await press('Give roles')
        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['viewer'],
            expiresAt: null,
            onlyNew: true
        })
    })

    it('asks for a passkey confirmation, then sends the same request again', async () => {
        managed()
        server.passkey = true
        server.members = [owner, kim]
        server.projectAccess = []
        server.projectAccessWriteProblem = {
            status: 403,
            body: {
                code: 'auth.step_up_required',
                detail: 'Making someone a project admin needs a passkey confirmation.'
            }
        }
        await render('/projects/web/access')
        await press('Add people')
        await type(emailField(), 'kim@acme.test')
        await press('Find person')
        await tick('Project admin')
        await press('Give roles')
        expect(dialogText()).toContain('needs a passkey confirmation')
        await press('Confirm with your passkey')
        const puts = sent('PUT', '/access/u-kim')
        expect(passkey.signIn).toHaveBeenCalled()
        expect(puts).toHaveLength(2)
        expect(puts[1]?.body).toEqual(puts[0]?.body)
        expect(container.querySelector('dialog')).toBeNull()
    })

    it('offers Save only when something changed, and asks about roles before and after', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        expect(dialogText()).not.toContain('Change the roles of')
        expect(button('Save changes')?.disabled).toBe(true)
        await tick('Deployer')
        await tick('Approver')
        expect(dialogText()).toContain('Change the roles of Kim Duarte from Approver to Deployer?')
        expect(button('Save changes')?.disabled).toBe(false)
        await press('Save changes')
        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['deployer'],
            expiresAt: null
        })
        expect(listed().join(' ')).toContain('Deployer')
        expect(container.querySelector('dialog')).toBeNull()
        expect(document.activeElement?.textContent).toBe('Change roles Kim Duarte')
    })

    it('asks only about the end when it changes, with the old and new day and time', async () => {
        managed()
        const old = '2027-01-05T10:00:00.000Z'
        const at = Date.now() + 5 * 24 * 60 * 60 * 1000
        server.projectAccess = [person('u-kim', ['approver'], { expiresAt: old })]
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await type(endField(), localValue(at))
        const newEnd = new Date(localValue(at)).toISOString()
        expect(dialogText()).toContain(
            `Change the end for Kim Duarte from ${shownAt(old)} to ${shownAt(newEnd)}?`
        )
        await press('Save changes')
        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['approver'],
            expiresAt: newEnd
        })
    })

    it('says both roles and end when both change', async () => {
        managed()
        const old = '2027-01-05T10:00:00.000Z'
        const at = Date.now() + 5 * 24 * 60 * 60 * 1000
        server.projectAccess = [person('u-kim', ['approver'], { expiresAt: old })]
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await tick('Deployer')
        await tick('Approver')
        await type(endField(), localValue(at))
        const newEnd = new Date(localValue(at)).toISOString()
        expect(dialogText()).toContain(
            `Change the roles of Kim Duarte from Approver to Deployer, and the end from ${shownAt(old)} to ${shownAt(newEnd)}?`
        )
    })

    it('takes every role away after asking, with the last button named Take roles away', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        await render('/projects/web/access')
        await press('Take roles away Kim Duarte')
        expect(dialogText()).toContain('Take away every role from Kim Duarte?')
        expect(dialogText()).toContain('They have Approver.')
        expect(button('Take roles away')).toBeDefined()
        await press('Take roles away')
        expect(sent('DELETE', '/access/u-kim')).toHaveLength(1)
        expect(listed()).toEqual([])
        expect(text()).toContain('No one holds a project role here yet.')
        expect(document.activeElement?.textContent).toBe('Add people')
    })

    it('moves the focus to the next row when one is taken away', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver']), person('u-priya', ['deployer'])]
        await render('/projects/web/access')
        await press('Take roles away Kim Duarte')
        await press('Take roles away')
        expect(document.activeElement?.textContent).toBe('Change roles Priya Raman')
    })

    it('tells an organization admin they keep a Project admin’s rights when they drop their own Project admin role', async () => {
        server.permissions = ['org.manage', 'project.access.manage']
        server.projectPermissions = ['project.access.manage']
        server.projectAccess = [person('u-owner', ['project_admin'])]
        await render('/projects/web/access')
        await press('Change roles Alice Moreau')
        await tick('Viewer')
        await tick('Project admin')
        expect(dialogText()).toContain(
            "You keep a Project admin's rights in this project through your organization role."
        )
        expect(dialogText()).not.toContain('You are taking away')
        expect(button('Save changes')?.disabled).toBe(false)
    })

    it('warns a project admin who keeps no organization role and has another admin', async () => {
        managed()
        server.projectAccess = [person('u-owner', ['project_admin']), person('u-kim', ['project_admin'])]
        await render('/projects/web/access')
        await press('Change roles Alice Moreau')
        await tick('Viewer')
        await tick('Project admin')
        expect(dialogText()).toContain('You are taking away your own Project admin role.')
        expect(dialogText()).toContain(
            'unless another Project admin, or an organization owner or admin, gives it back'
        )
        expect(dialogText()).not.toContain('Afterwards only owners and admins')
    })

    it('warns the only Project admin that only the organization can give roles back, and blocks nothing', async () => {
        managed()
        server.projectAccess = [person('u-owner', ['project_admin']), person('u-kim', ['viewer'])]
        await render('/projects/web/access')
        await press('Change roles Alice Moreau')
        await tick('Viewer')
        await tick('Project admin')
        expect(dialogText()).toContain(
            'You are taking away your own Project admin role. Afterwards only owners and admins of the organization can give roles here.'
        )
        expect(button('Save changes')?.disabled).toBe(false)
    })

    it('warns before taking every role from the only Project admin, and blocks nothing', async () => {
        server.permissions = ['org.manage', 'project.access.manage']
        server.projectPermissions = ['project.access.manage']
        server.projectAccess = [person('u-kim', ['project_admin'])]
        await render('/projects/web/access')
        await press('Take roles away Kim Duarte')
        expect(dialogText()).toContain(
            'Afterwards only owners and admins of the organization can give roles here.'
        )
        expect(dialogText()).toContain('Take away every role from Kim Duarte?')
        expect(button('Take roles away')?.disabled).toBe(false)
    })

    it('says the server’s refusal over the dialog, and keeps what was chosen', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        server.projectAccessWriteProblem = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'You may not change these roles.' },
            times: 99
        }
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await tick('Deployer')
        await tick('Approver')
        await press('Save changes')
        expect(dialogText()).toContain('You may not change these roles.')
        expect(dialog()).not.toBeNull()
        expect(dialogText()).toContain('from Approver to Deployer')
        expect(listed().join(' ')).toContain('Approver')
    })

    it('says in Thai why access was refused, over the dialog', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        const detail =
            "Only project admins of web and the organization's owners and admins can see and change who holds roles in it."
        server.projectAccessWriteProblem = {
            status: 403,
            body: {
                code: 'auth.forbidden',
                detail,
                words: { id: 'auth.forbidden.access', params: { project: 'web' } }
            },
            times: 99
        }
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await tick('Deployer')
        await press('Save changes')
        await act(() => chooseLocale('th'))

        expect(dialogText()).toContain('เฉพาะผู้ดูแลโปรเจกต์ web และเจ้าของหรือผู้ดูแลองค์กร')
        expect(dialogText()).not.toContain(detail)
    })

    it('says in Thai what is wrong with an email address the server refuses', async () => {
        managed()
        server.members = [owner]
        const message = 'Too long: an email address has at most 320 characters.'
        server.projectPersonProblem = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'Send ?email=<address> once, with one email address.',
                words: { id: 'validation.failed.email' },
                errors: [
                    {
                        pointer: '/email',
                        code: 'invalid',
                        message,
                        words: { id: 'validation.email_long', params: { max: 320 } }
                    }
                ]
            },
            times: 99
        }
        await render('/projects/web/access')
        await press('Add people')
        await type(emailField(), 'nobody@acme.test')
        await press('Find person')
        expect(dialogText()).toContain(message)
        await act(() => chooseLocale('th'))

        expect(dialogText()).toContain('ยาวเกินไป อีเมลยาวได้ไม่เกิน 320 อักขระ')
        expect(dialogText()).not.toContain(message)
    })

    it('says a changed list after a conflict, and keeps the dialog open', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        server.projectAccessWriteProblem = {
            status: 409,
            body: {
                code: 'access.changed',
                detail: 'The roles of user u-kim in project web changed while the request ran.'
            },
            times: 99
        }
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await tick('Deployer')
        await tick('Approver')
        await press('Save changes')
        expect(dialogText()).toContain('changed while the request ran')
        expect(dialog()).not.toBeNull()
    })

    it('acts as the person the page opened for, not whoever the cookie now is', async () => {
        managed()
        server.members = [owner, kim]
        server.projectAccess = [person('u-kim', ['approver'])]
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await tick('Deployer')
        await tick('Approver')
        server.userId = 'u-kim'
        await press('Save changes')
        expect(sent('PUT', '/access/u-kim')[0]?.viewer).toBe('u-owner')
        expect(dialogText()).toContain('Open the project again.')
    })

    it('leaves Add people disabled while the roles held are unknown', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = [person('u-kim', ['project_admin'])]
        server.projectAccessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Access is down.' },
            times: 99
        }
        await render('/projects/web/access')
        expect(button('Add people')?.disabled).toBe(true)
        expect(text()).toContain('Access is down.')
    })

    it('clears the passkey confirmation when the refused write is edited', async () => {
        managed()
        server.passkey = true
        server.members = [owner, kim]
        server.projectAccess = []
        server.projectAccessWriteProblem = {
            status: 403,
            body: {
                code: 'auth.step_up_required',
                detail: 'Making someone a project admin needs a passkey confirmation.'
            }
        }
        await render('/projects/web/access')
        await press('Add people')
        await type(emailField(), 'kim@acme.test')
        await press('Find person')
        await tick('Project admin')
        await press('Give roles')
        expect(button('Confirm with your passkey')).toBeDefined()
        await tick('Project admin')
        await tick('Viewer')
        expect(button('Confirm with your passkey')).toBeUndefined()
        await press('Give roles')
        expect(passkey.signIn).not.toHaveBeenCalled()
        expect(sent('PUT', '/access/u-kim')[1]?.body).toEqual({
            roles: ['viewer'],
            expiresAt: null,
            onlyNew: true
        })
    })

    it('does not close the dialog on Escape while a write is under way', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        let release: () => void = () => {}
        server.holdProjectAccessWrite = new Promise<void>((resolve) => {
            release = resolve
        })
        await render('/projects/web/access')
        await press('Add people')
        await choosePerson('u-kim')
        await tick('Viewer')
        await press('Give roles')
        const cancel = new Event('cancel', { bubbles: true, cancelable: true })
        await act(async () => {
            dialog()?.dispatchEvent(cancel)
        })
        expect(cancel.defaultPrevented).toBe(true)
        expect(dialog()).not.toBeNull()
        await act(async () => release())
        await settle()
        expect(container.querySelector('dialog')).toBeNull()
    })

    it.each([
        ['add', 'Add people', 'Give roles'],
        ['change', 'Change roles Kim Duarte', 'Save changes'],
        ['removal', 'Take roles away Kim Duarte', 'Take roles away']
    ])(
        'keeps the %s dialog through a close by the browser, and says the refusal in it',
        async (kind, asked, confirm) => {
            managed()
            // Who may list the members picks the person from them.
            server.permissions = ['org.manage']
            server.members = [owner, kim]
            server.projectAccess = kind === 'add' ? [] : [person('u-kim', ['approver'])]
            await render('/projects/web/access')
            await press(asked)
            if (kind === 'add') await choosePerson('u-kim')
            if (kind !== 'removal') await tick('Deployer')

            // The refusal of the write is on its way until released.
            let release = () => {}
            const held = new Promise<void>((resolve) => {
                release = resolve
            })
            const answer = globalThis.fetch
            vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
                if (url.includes('/access/')) await held
                return answer(url, init)
            })
            server.projectAccessWriteProblem = {
                status: 403,
                body: { code: 'auth.forbidden', detail: 'You may not change these roles.' }
            }
            await press(confirm)

            const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
            await act(async () => void document.body.dispatchEvent(key))
            expect(key.defaultPrevented).toBe(true)
            await act(async () => dialog()?.close())
            await settle()
            expect(dialog()?.open).toBe(true)

            await act(async () => release())
            await settle()
            expect(dialogText()).toContain('You may not change these roles.')
            if (kind === 'add') expect(dialog()?.querySelector('select')?.value).toBe('u-kim')
            // With the answer there, the dialog is the person's to close again.
            const after = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
            await act(async () => void document.body.dispatchEvent(after))
            expect(after.defaultPrevented).toBe(false)
            await act(async () => dialog()?.close())
            await settle()
            expect(dialog()).toBeNull()
        }
    )

    /** Another admin's grant to Kim, made after the list was read; the server then refuses a new one. */
    const givenMeanwhile = () => {
        server.projectAccess = [person('u-kim', ['approver'])]
        server.projectAccessWriteProblem = {
            status: 409,
            body: { code: 'access.changed', detail: 'User u-kim holds roles already.' },
            times: 1
        }
    }
    const said = 'Kim Duarte was given roles here in the meantime, so nothing was changed now.'

    it('says someone gave them roles meanwhile, reads the list again and leaves the change to it', async () => {
        managed()
        server.permissions = ['org.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        await choosePerson('u-kim')
        await tick('Deployer')
        givenMeanwhile()

        await press('Give roles')

        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['deployer'],
            expiresAt: null,
            onlyNew: true
        })
        expect(dialogText()).toContain(said)
        expect(dialogText()).not.toContain('holds roles already')
        expect(listed()).toEqual([expect.stringContaining('Kim Duarte')])
        // They are on offer no longer, so there is nothing to press, and no choice was forgotten.
        expect(dialog()?.querySelector('select')?.value).toBe('')
        expect(button('Give roles')?.disabled).toBe(true)
        expect(dialogText()).not.toContain('Choose a person.')

        await press('Cancel')
        expect(dialog()).toBeNull()
        expect(document.activeElement?.textContent).toBe('Change roles Kim Duarte')
    })

    it.each([true, false])(
        'has nobody left to add once the last one holds roles (refused: %s)',
        async (asked) => {
            managed()
            server.permissions = ['org.manage']
            server.members = [owner, kim]
            const others = [person(owner.userId, ['builder'])]
            server.projectAccess = others
            await render('/projects/web/access')
            await press('Add people')
            await choosePerson('u-kim')
            await tick('Deployer')
            givenMeanwhile()
            server.projectAccess.push(...others)
            if (asked) {
                await press('Give roles')
                expect(dialogText()).toContain(said)
                // Going on in it puts the refusal away.
                await tick('Viewer')
                expect(dialogText()).not.toContain(said)
            } else {
                await act(async () => void queries.invalidateQueries())
                await settle()
            }

            expect(dialog()?.querySelector('select')).toBeNull()
            expect(button('Give roles')?.disabled).toBe(true)
            await press('Cancel')
            expect(button('Add people')).toBeUndefined()
            const at = document.activeElement
            if (asked) expect(at?.textContent).toBe('Change roles Kim Duarte')
            else expect(at?.tagName).toBe('MAIN')
        }
    )

    it('says it in Thai of someone found by email, and only once', async () => {
        managed()
        await chooseLocale('th', false)
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('เพิ่มคน')
        await type(emailField(), 'kim@acme.test')
        await press('ค้นหาบุคคล')
        await tick('Deployer')
        givenMeanwhile()

        await press('ให้บทบาท')

        expect(dialogText()).toContain('Kim Duarte ได้รับบทบาทที่นี่ไปแล้วในระหว่างนี้')
        expect(dialogText()).not.toContain('คนนี้ถือบทบาทที่นี่แล้ว')

        // Looked up again, they are someone who holds roles here, as anyone else is who does.
        await press('ค้นหาบุคคล')
        expect(dialogText()).not.toContain('ในระหว่างนี้')
        expect(dialogText()).toContain('คนนี้ถือบทบาทที่นี่แล้ว')
    })

    it('sends a change of roles without expecting none', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await tick('Deployer')
        await press('Save changes')

        expect(sent('PUT', '/access/u-kim')[0]?.body).not.toHaveProperty('onlyNew')
    })

    it('says a missing project instead of a role refusal', async () => {
        server.accessProblem = {
            status: 404,
            body: { code: 'not_found', detail: 'There is no project web in this organization.' },
            times: 99
        }
        await render('/projects/web/access')
        expect(text()).toContain('There is no project web in this organization.')
        expect(text()).not.toContain('Only project admins of this project')
    })

    it('asks no question of roles taken away in the change dialog, only says a role is needed', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await tick('Approver')
        expect(dialogText()).not.toContain('They will have none')
        expect(button('Save changes')?.disabled).toBe(false)
        await press('Save changes')
        expect(dialogText()).toContain('Tick at least one role.')
        expect(sent('PUT', '/access/u-kim')).toHaveLength(0)
    })

    it('says a failed removal over the dialog, and keeps it open', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        server.projectAccessWriteProblem = {
            status: 500,
            body: { code: 'unavailable', detail: 'The roles could not be taken away.' },
            times: 99
        }
        await render('/projects/web/access')
        await press('Take roles away Kim Duarte')
        await press('Take roles away')
        expect(dialogText()).toContain('The roles could not be taken away.')
        expect(dialog()).not.toBeNull()
    })

    it('reads the roles again when a removal finds none left', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['approver'])]
        await render('/projects/web/access')
        await press('Take roles away Kim Duarte')
        server.projectAccess = []
        await press('Take roles away')
        expect(dialogText()).toContain('holds no roles in project web')
        expect(text()).toContain('No one holds a project role here yet.')
    })

    it('says the access offline message while the roles are being read for the first time', async () => {
        onlineManager.setOnline(false)
        await render('/projects/web/access', false, (client) => {
            client.setQueryData(['me'], {
                user: {
                    id: 'u-owner',
                    email: 'alice@acme.test',
                    name: 'Alice Moreau',
                    isInstanceAdmin: false
                },
                organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
                activeOrganizationId: 'o-1',
                workingOrganizationId: 'o-1',
                permissions: ['project.create']
            })
        })
        await settle()
        expect(text()).toContain('This browser is offline. Who holds roles is read once it is back online.')
    })

    it('says the access offline message while the list is read', async () => {
        onlineManager.setOnline(false)
        await render('/projects/web/access', false, (client) => {
            client.setQueryData(['me'], {
                user: {
                    id: 'u-owner',
                    email: 'alice@acme.test',
                    name: 'Alice Moreau',
                    isInstanceAdmin: false
                },
                organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
                activeOrganizationId: 'o-1',
                workingOrganizationId: 'o-1',
                permissions: ['project.create']
            })
            client.setQueryData([PROJECT_ACCESS, 'o-1', 'u-owner', 'web'], {
                permissions: ['project.access.manage']
            })
        })
        await settle()
        expect(text()).toContain('This browser is offline. Who holds roles is read once it is back online.')
    })

    it('says the server’s reason for a permission refusal that is not about the role', async () => {
        server.accessProblem = {
            status: 409,
            body: {
                code: 'auth.organization_changed',
                detail: 'This session no longer works in the organization the request was made for.'
            },
            times: 99
        }
        await render('/projects/web/access')
        expect(text()).toContain('This session no longer works in the organization the request was made for.')
        expect(text()).not.toContain('Only project admins of this project')
    })

    it('offers an end the form accepts and names it as a day and time', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        await choosePerson('u-kim')
        await tick('Builder')
        await act(async () => noEndBox().click())
        expect(dialogText()).toContain('Day and time')
        const earliest = endField().min
        await type(endField(), earliest)
        await press('Give roles')
        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['builder'],
            expiresAt: new Date(earliest).toISOString(),
            onlyNew: true
        })
    })

    it('says the server’s email fault under the field rather than as a request detail', async () => {
        managed()
        server.members = [owner, kim]
        await render('/projects/web/access')
        await press('Add people')
        await type(emailField(), 'kim')
        await press('Find person')
        expect(dialogText()).toContain('Not an email address: write it whole, such as name@example.com.')
        expect(dialogText()).not.toContain('Send ?email=')
        expect(dialogText()).not.toContain('Roles in this project')
    })

    it('asks again who is signed in when the email lookup is refused', async () => {
        managed()
        server.members = [owner, kim]
        await render('/projects/web/access')
        await press('Add people')
        const before = server.requests.filter(({ url }) => url === '/api/v1/me').length
        server.projectPersonProblem = {
            status: 409,
            body: { code: 'auth.session_changed', detail: 'Open the project again.' },
            times: 1
        }
        await type(emailField(), 'kim@acme.test')
        await press('Find person')
        await settle()
        expect(dialogText()).toContain('Open the project again.')
        expect(server.requests.filter(({ url }) => url === '/api/v1/me').length).toBeGreaterThan(before)
    })

    it.each(['Cancel', 'Escape'])('closes an open dialog with %s once the page stopped', async (way) => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(dialog()?.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true)
        const cancel = new Event('cancel', { bubbles: true, cancelable: true })
        if (way === 'Cancel') await press('Cancel')
        else await act(async () => void (dialog()?.dispatchEvent(cancel) && dialog()?.close()))
        await settle()
        expect(container.querySelector('dialog')).toBeNull()
    })

    it('closes the dialog after a write refused because the session changed', async () => {
        server.permissions = ['org.manage']
        server.projectPermissions = ['project.access.manage']
        server.members = [owner, kim]
        server.projectAccess = []
        await render('/projects/web/access')
        await press('Add people')
        await choosePerson('u-kim')
        await tick('Viewer')
        server.userId = 'u-kim'
        await press('Give roles')
        expect(dialogText()).toContain('Open the project again.')
        await press('Cancel')
        expect(container.querySelector('dialog')).toBeNull()
    })

    it('asks for a passkey when extending a Project admin binding, and sends it again', async () => {
        managed()
        server.passkey = true
        server.members = [owner, kim]
        server.projectAccess = [person('u-kim', ['project_admin'], { expiresAt: '2027-01-05T10:00:00.000Z' })]
        server.projectAccessWriteProblem = {
            status: 403,
            body: {
                code: 'auth.step_up_required',
                detail: 'Making someone a project admin needs a passkey confirmation.'
            }
        }
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        const at = Date.now() + 5 * 24 * 60 * 60 * 1000
        await type(endField(), localValue(at))
        await press('Save changes')
        expect(button('Confirm with your passkey')).toBeDefined()
        await press('Confirm with your passkey')
        const puts = sent('PUT', '/access/u-kim')
        expect(passkey.signIn).toHaveBeenCalled()
        expect(puts).toHaveLength(2)
        expect(puts[1]?.body).toEqual(puts[0]?.body)
        expect(container.querySelector('dialog')).toBeNull()
    })

    it('changes roles on a binding with seconds without judging its unchanged end', async () => {
        managed()
        const expired = new Date(Date.now() - 1000).toISOString()
        server.projectAccess = [person('u-kim', ['approver'], { expiresAt: expired })]
        await render('/projects/web/access')
        await press('Change roles Kim Duarte')
        await tick('Deployer')
        await tick('Approver')
        expect(button('Save changes')?.disabled).toBe(false)
        await press('Save changes')
        expect(sent('PUT', '/access/u-kim')[0]?.body).toEqual({
            roles: ['deployer'],
            expiresAt: expired
        })
    })

    it('joins three roles in Thai as the Audit page does, with the role names still English', async () => {
        await chooseLocale('th', false)
        managed()
        server.projectAccess = [
            person('u-kim', ['builder', 'deployer', 'approver'], { grantedBy: null, grantedByName: null })
        ]
        await render('/projects/web/access')
        expect(container.querySelector('h1')?.textContent).toBe('สิทธิ์เข้าถึง')
        expect(text()).toContain('Builder Deployer และ Approver')
        expect(text()).not.toContain('Builder และ')
        expect(text()).toContain('การจัดการ')
        expect(text()).toContain('เปลี่ยนบทบาท')
        expect(text()).toContain('ถอนบทบาท')
        await press('ถอนบทบาท Kim Duarte')
        expect(dialogText()).toContain('ถอนบทบาททั้งหมดจาก Kim Duarte หรือไม่?')
        expect(dialogText()).toContain('คนนี้มี Builder Deployer และ Approver')
        expect(dialogText()).not.toContain(',')
    })
})
