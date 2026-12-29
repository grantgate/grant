// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// When and how an environment opens (04 §7.2): approvals and the passkey, against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { TYPING_MS } from '../draft-saver.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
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
import { asPublished } from './published.fixtures.ts'

scriptedPages()
movedClock()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const staging = { id: 'staging', name: 'Staging' }
const production = { id: 'production', name: 'Production', protected: true }
/** The environments as publishing stores them, with every default written, and the document they are in. */
const published = (environments: unknown) => {
    const document = asPublished({ ...starter, environments })
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }

    return document
}
/** A published environment opened as the next draft holds it; what it holds is answered. */
const openPublished = async (environment: Record<string, unknown>) => {
    const document = published([environment])
    server.draft = draftAt(1, document)
    await open(document.environments[0])

    return document.environments[0].policies
}

const click = async (target: HTMLElement | null | undefined) => {
    if (!target) throw new Error(`Nothing to press in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const dialog = () => window.document.querySelector('dialog') as HTMLDialogElement
const text = () => dialog().textContent ?? ''
const open = async (environment: Record<string, unknown>) => {
    server.draft ??= draftAt(1, { ...starter, environments: [environment] })
    await render('/projects/web/configure/environments')
    await click(
        window.document.querySelector<HTMLElement>(
            `button[aria-label="When and how it opens: ${environment.name}"]`
        )
    )
}
/** The control under a label, by its words. */
const control = <T extends HTMLElement = HTMLSelectElement>(label: string) => {
    const found = [...dialog().querySelectorAll('label')].find((each) => each.textContent === label)
    if (!found) throw new Error(`No control "${label}" in: ${text()}`)

    return (found.htmlFor ? window.document.getElementById(found.htmlFor) : found.querySelector('input')) as T
}
const choose = async (label: string, value: string) => {
    const select = control(label)
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
const options = (label: string) => [...control(label).options].map((each) => each.textContent)
const policies = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { environments: Record<string, unknown>[] } })
        ?.document.environments[0]?.policies
/** Once what was typed has stopped long enough to be saved. */
const saved = async () => {
    await waitInAct(() => vi.advanceTimersByTimeAsync(TYPING_MS + 100))
    await settle()
}
const REQUIRED = 'Approvals a run needs'
const ANYONE = 'Anyone who holds the Approver or Project admin role, and organization owners and admins'
const SELF = 'May whoever asked for a run approve it'
const STANDS = 'How long a request waits'

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('approvals of an environment', () => {
    it('writes how many are needed, and takes the policies out when nothing is left', async () => {
        await open(staging)
        expect(options(REQUIRED)).toEqual(['Not set: none', '1', '2', '3', '4', '5'])

        await choose(REQUIRED, '2')
        expect(policies()).toEqual({ approvals: { required: 2 } })

        await choose(REQUIRED, '')
        expect(policies()).toBeUndefined()
    })

    it('shows what publishing writes by itself as not chosen', async () => {
        await openPublished(staging)

        expect(control(REQUIRED).value).toBe('')
        expect(options(REQUIRED)).toEqual(['Not set: none', '1', '2', '3', '4', '5'])
        expect(control(SELF).value).toBe('')
        expect(control<HTMLInputElement>(STANDS).value).toBe('')
        expect(control<HTMLInputElement>('Ask for a passkey before a run or an approval').checked).toBe(false)
    })

    it('offers a published protected one no second 1 beside the one it gets', async () => {
        await openPublished(production)

        expect(control(REQUIRED).value).toBe('')
        expect(options(REQUIRED)).toEqual(['Not set: 1, as it is protected', '2', '3', '4', '5'])
        expect(text()).not.toContain('JSON')
    })

    it('writes the published default again where a value is left to it', async () => {
        const before = await openPublished(staging)
        await choose(REQUIRED, '2')
        await choose(REQUIRED, '')
        await choose(SELF, 'false')
        await choose(SELF, '')

        expect(policies()).toEqual(before)

        await type(control<HTMLInputElement>(STANDS), '1h')
        await type(control<HTMLInputElement>(STANDS), '')
        await saved()
        expect(policies()).toEqual(before)
    })

    it('offers two answers to whether the asker may approve', async () => {
        await open(staging)

        expect(options(SELF)).toEqual(['No', 'Yes, unless the action says no'])
        await choose(SELF, 'false')
        expect(policies()).toEqual({ approvals: { preventSelfApproval: false } })
    })

    it('shows a value it does not offer as it is written', async () => {
        await open({ ...staging, policies: { approvals: { required: 9, preventSelfApproval: 'no' } } })

        expect(control(REQUIRED).selectedOptions[0]?.textContent).toBe('Written as 9')
        expect(control(SELF).selectedOptions[0]?.textContent).toBe('Written as no')
    })

    it.each(['30s', '31d'])('says of a wait of %s, which publishing refuses, no expiry', async (wait) => {
        await open({ ...staging, policies: { approvals: { expiresAfter: wait } } })

        expect(control<HTMLInputElement>(STANDS).value).toBe(wait)
        expect(text()).not.toContain('expires after')
    })

    it('says the expiry of a wait of 30 days, the longest taken', async () => {
        await open({ ...staging, policies: { approvals: { expiresAfter: '30d' } } })

        expect(text()).toContain('expires after 30 days.')
    })

    it('leaves what it does not show where it is', async () => {
        await open({ ...staging, policies: { approvals: { required: 1 }, freezeBehavior: 'break_glass' } })
        await choose(REQUIRED, '')

        expect(policies()).toEqual({ freezeBehavior: 'break_glass' })
    })

    it('offers a protected one nothing below what it gets by itself, and says who sets that', async () => {
        server.guardrails = { ...server.guardrails, minApprovalsOnProtected: 2 }
        await open(production)

        expect(options(REQUIRED)).toEqual(['Not set: 2, as it is protected', '2', '3', '4', '5'])
        expect(text()).toContain('Your organization asks at least 2 approvals')
    })

    it('shows what is written below the minimum, with what is wrong with it', async () => {
        await open({ ...production, policies: { approvals: { required: 0 } } })

        expect(control(REQUIRED).value).toBe('0')
        expect(text()).toContain('requires no approvals')
    })

    it('says a protected one never lets the asker approve, as its own rule', async () => {
        await open(production)

        expect(text()).toContain('Whoever asked for a run in a protected environment cannot approve it.')
        expect(() => control(SELF)).toThrow()
    })

    it('lets a written yes on a protected one be taken out', async () => {
        await open({ ...production, policies: { approvals: { preventSelfApproval: false } } })
        await choose(SELF, '')

        expect(policies()).toBeUndefined()
    })

    it('chooses who can approve, and goes back to anyone when nobody is left', async () => {
        await open(staging)
        await click(control<HTMLInputElement>('Only these'))
        expect(sent('PUT', '/draft')).toHaveLength(0)
        expect(text()).toContain('Tick who can')

        const role = control<HTMLInputElement>('Deployer')
        await click(role)
        expect(policies()).toEqual({
            approvals: { approvers: { roles: ['deployer'], users: [], groups: [] } }
        })

        await click(control<HTMLInputElement>('Deployer'))
        expect(policies()).toBeUndefined()
    })

    it('brings the list back as it was after “anyone” was passed over', async () => {
        const approvers = { roles: ['approver'], users: ['ada@acme.test'], groups: ['leads'] }
        await open({ ...staging, policies: { approvals: { approvers } } })
        await click(control<HTMLInputElement>(ANYONE))
        expect(policies()).toBeUndefined()

        await click(control<HTMLInputElement>('Only these'))
        expect(policies()).toEqual({ approvals: { approvers } })
    })

    it('brings the published list where none was written while the sheet was open', async () => {
        const approvers = { roles: ['approver'], users: [], groups: [] }
        const document = published([{ ...staging, policies: { approvals: { approvers } } }])
        const { approvals, ...rest } = document.environments[0].policies
        server.draft = draftAt(1, {
            ...document,
            environments: [{ ...document.environments[0], policies: rest }]
        })
        await open(staging)
        await click(control<HTMLInputElement>('Only these'))

        expect(policies()).toMatchObject({ approvals: { approvers } })
    })

    it('says which roles approve at all, and warns where none ticked does', async () => {
        await open(staging)
        await click(control<HTMLInputElement>('Only these'))
        expect(text()).toContain('Approving takes the approver or project admin role')
        expect(text()).toContain('so can organization owners and admins')

        await click(control<HTMLInputElement>('Deployer'))
        expect(text()).toContain('None of the roles ticked approves by itself')

        await click(control<HTMLInputElement>('Approver'))
        expect(text()).not.toContain('None of the roles ticked')
    })

    it('writes how long a request waits and says it in words', async () => {
        await open(staging)
        expect(text()).toContain('expires after 1 day.')

        await type(control<HTMLInputElement>(STANDS), '90m')
        await saved()

        expect(text()).toContain('expires after 1 hour 30 minutes.')
        expect(policies()).toEqual({ approvals: { expiresAfter: '90m' } })
    })

    it('does not break on approvals of the wrong shape', async () => {
        await open({ ...staging, policies: { approvals: 'two' } })

        expect(text()).toContain('Written in a way this page cannot show. It stays as it is.')
        expect(() => control(REQUIRED)).toThrow()
    })

    it('does not break on policies of the wrong shape', async () => {
        await open({ ...staging, policies: [] })

        expect(text()).toContain('The policies of this environment are written in a way')
        expect(dialog().querySelector('select')).toBeNull()
    })

    it('can be read and not changed by someone who may only look', async () => {
        server.permissions = []
        published([{ ...staging, policies: { approvals: { required: 3 } } }])
        await render('/projects/web/configure/environments')
        await click(window.document.querySelector<HTMLElement>('button[aria-label^="When and how"]'))

        expect(control(REQUIRED).value).toBe('3')
        expect(dialog().querySelector('fieldset')?.disabled).toBe(true)
    })
})

describe('the passkey of an environment', () => {
    const ASK = 'Ask for a passkey before a run or an approval'

    it('is asked where it is ticked, and leaves the field out where it is not', async () => {
        await open(staging)
        await click(control<HTMLInputElement>(ASK))
        expect(policies()).toEqual({ stepUp: true })

        await click(control<HTMLInputElement>(ASK))
        expect(policies()).toBeUndefined()
    })

    it('is the protection’s own on a protected one, whatever is written', async () => {
        await open({ ...production, policies: { stepUp: false } })

        expect(text()).toContain('As it is protected, whoever starts a run or approves one confirms')
        expect(text()).not.toContain('stepUp')
        expect(() => control(ASK)).toThrow()
    })

    it('says so where the server offers no passkeys', async () => {
        await open(production)

        expect(text()).toContain('passkeys turned off')
    })

    it('says nothing of it where passkeys are on', async () => {
        server.passkey = true
        await open(production)

        expect(text()).not.toContain('passkeys turned off')
    })
})

describe('in Thai', () => {
    it('says the sheet', async () => {
        await chooseLocale('th', false)
        server.draft = draftAt(1, { ...starter, environments: [production] })
        await render('/projects/web/configure/environments')
        await click(window.document.querySelector<HTMLElement>('button[aria-label^="เปิดเมื่อไร"]'))

        expect(text()).toContain('Production เปิดเมื่อไรและอย่างไร')
        expect(text()).toContain('คนที่ขอ Run ใน Environment แบบ Protected อนุมัติของตัวเองไม่ได้')
    })
})

describe('office hours', () => {
    const ONLY = 'Runs only in office hours'
    const week = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [['09:00', '18:00']]]))
    const hours = (businessHours: unknown) => ({ ...staging, policies: { businessHours } })
    const box = (label: string) => dialog().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
    const labelled = (label: string) =>
        dialog().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    const written = () => (policies() as { businessHours?: Record<string, unknown> })?.businessHours

    it('turns on for the working week, and off without a trace', async () => {
        await open(staging)
        await click(control<HTMLInputElement>(ONLY))
        expect(written()).toEqual({ days: week })

        await click(control<HTMLInputElement>(ONLY))
        expect(policies()).toBeUndefined()
    })

    it('keeps a written null where what is published writes one', async () => {
        await openPublished(staging)
        await click(control<HTMLInputElement>(ONLY))
        await click(control<HTMLInputElement>(ONLY))

        expect(written()).toBeNull()
    })

    it('gets back what stood there when switched off and on again', async () => {
        const schedule = {
            timezone: 'Asia/Bangkok',
            days: { mon: [['10:00', '16:00']], sat: [['09:00', '12:00']] },
            holidays: ['2027-04-13'],
            outside: 'require_approval'
        }
        const before = await openPublished(hours(schedule))
        await click(control<HTMLInputElement>(ONLY))
        await click(control<HTMLInputElement>(ONLY))
        expect(policies()).toEqual(before)

        await click(control<HTMLInputElement>('Saturday'))
        await click(control<HTMLInputElement>('Saturday'))
        expect(policies()).toEqual(before)
    })

    it('brings back a day that was unticked, also after all of it was off', async () => {
        await open(hours({ days: { mon: [['10:00', '16:00']] } }))
        await click(control<HTMLInputElement>('Monday'))
        await click(control<HTMLInputElement>(ONLY))
        await click(control<HTMLInputElement>(ONLY))
        await click(control<HTMLInputElement>('Monday'))

        expect(written()?.days).toEqual({ mon: [['10:00', '16:00']] })
    })

    /** A draft that differs from what is published only in the office hours. */
    const changed = async (live: unknown, now: unknown) => {
        const document = published([hours(live)])
        const [environment] = document.environments
        server.draft = draftAt(1, {
            ...document,
            environments: [{ ...environment, policies: { ...environment.policies, businessHours: now } }]
        })
        await open(staging)

        return environment.policies
    }

    it('turns on with the published hours where the draft has none', async () => {
        const before = await changed({ days: { sat: [['10:00', '14:00']] }, holidays: ['2027-04-13'] }, null)
        await click(control<HTMLInputElement>(ONLY))

        expect(policies()).toEqual(before)
    })

    it('ticks a day with the hours it has where published', async () => {
        const live = { days: { mon: [['10:00', '16:00']] } }
        await changed(live, { days: {} })
        await click(control<HTMLInputElement>('Monday'))

        expect(written()?.days).toEqual(live.days)
    })

    it('lists a holiday written twice once, and removes both', async () => {
        await open(hours({ days: {}, holidays: ['2027-04-13', '2027-04-13', '2027-05-01'] }))
        const listed = () => [...dialog().querySelectorAll('.named li span')].map((each) => each.textContent)
        expect(listed()).toEqual(['2027-04-13', '2027-05-01'])

        await click(labelled('Remove 2027-04-13'))
        expect(listed()).toEqual(['2027-05-01'])
        expect(written()?.holidays).toEqual(['2027-05-01'])
    })

    it('starts more hours where the last end, and offers none after the end of the day', async () => {
        await open(hours({ days: { mon: [['09:00', '20:00']] } }))
        await click(labelled('Add hours on Monday'))

        expect(written()).toHaveProperty('days.mon', [
            ['09:00', '20:00'],
            ['20:00', '24:00']
        ])
        expect(labelled('Add hours on Monday')).toBeNull()
        await click(labelled('Remove hours 1 of Monday'))
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Monday from')
    })

    it('opens and closes a day, adds hours to one and takes them away', async () => {
        await open(hours({ days: { mon: [['09:00', '18:00']] } }))
        await click(control<HTMLInputElement>('Saturday'))
        expect(written()?.days).toEqual({ mon: [['09:00', '18:00']], sat: [['09:00', '18:00']] })

        await click(labelled('Add hours on Monday'))
        expect(written()).toHaveProperty('days.mon', [
            ['09:00', '18:00'],
            ['18:00', '24:00']
        ])
        await click(labelled('Remove hours 2 of Monday'))
        expect(window.document.activeElement?.getAttribute('aria-label')).toBe('Add hours on Monday')

        await click(control<HTMLInputElement>('Monday'))
        await click(control<HTMLInputElement>('Saturday'))
        expect(written()).toEqual({ days: {} })
        expect(text()).toContain('every run is outside office hours')
    })

    it('writes what is typed, and says what is wrong with it at its day', async () => {
        await open(hours({ days: { mon: [['09:00', '18:00']] } }))
        await type(box('Monday until') as HTMLInputElement, '08:00')
        await saved()

        expect(written()).toHaveProperty('days.mon', [['09:00', '08:00']])
        expect(box('Monday until')?.getAttribute('aria-invalid')).toBe('true')
        expect(box('Monday until')?.closest('fieldset')?.textContent).toContain(
            '`from` must be before `to`'.replaceAll('`', '')
        )
    })

    it('names the project’s time zone where none is written', async () => {
        server.draft = draftAt(1, {
            ...starter,
            project: { ...(starter.project as object), timezone: 'Asia/Bangkok' },
            environments: [hours({ days: {} })]
        })
        await open(staging)

        expect(text()).toContain('Empty: Asia/Bangkok, the project')
    })

    it('adds a holiday once and removes it', async () => {
        await open(hours({ days: {}, holidays: ['2027-04-13'] }))
        const date = dialog().querySelector<HTMLInputElement>('input[type="date"]') as HTMLInputElement
        const add = () =>
            click(
                [...dialog().querySelectorAll('button')].find((each) => each.textContent === 'Add the date')
            )
        await type(date, '2027-01-01')
        await add()
        expect(written()?.holidays).toEqual(['2027-01-01', '2027-04-13'])

        await click(labelled('Remove 2027-01-01'))
        await click(labelled('Remove 2027-04-13'))
        expect(written()).toEqual({ days: {} })
        expect(window.document.activeElement).toBe(date)
    })

    it('leaves blocking unwritten, and writes asking for an approval', async () => {
        await open(hours({ days: {} }))
        await click(control<HTMLInputElement>('Ask for an approval'))
        expect(written()?.outside).toBe('require_approval')

        await click(control<HTMLInputElement>('No run starts'))
        expect(written()).toEqual({ days: {} })
    })

    it('says a written break glass for what it does', async () => {
        await open(hours({ days: {}, outside: 'break_glass' }))

        expect(text()).toContain('Written as break_glass. Grant cannot override office hours yet')
        expect(control<HTMLInputElement>('No run starts').checked).toBe(false)
    })

    it('leaves a schedule it cannot show as it is', async () => {
        await open(hours({ days: { mon: ['09:00-18:00'] } }))

        expect(text()).toContain('Written in a way this page cannot show')
        expect(dialog().querySelector('input[type="date"]')).toBeNull()
        expect(control<HTMLInputElement>(ONLY).checked).toBe(true)
    })

    it('names the days in Thai', async () => {
        await chooseLocale('th', false)
        server.draft = draftAt(1, { ...starter, environments: [hours({ days: {} })] })
        await render('/projects/web/configure/environments')
        await click(window.document.querySelector<HTMLElement>('button[aria-label^="เปิดเมื่อไร"]'))

        expect(text()).toContain('วันจันทร์')
    })
})
