// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Audit page in Thai, and a filter kept while the language is switched.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { AuditItem } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import { button, container, render, scriptedPages, server, settle } from './project-pages.fixtures.tsx'

scriptedPages()

const item = (over: Partial<AuditItem> = {}): AuditItem => ({
    id: 'a-1',
    at: '2026-12-20T09:00:00.000Z',
    action: 'project.created',
    actor: { type: 'user', id: 'u-alex', name: 'Alex' },
    subject: { type: 'project', id: 'p-1', name: 'Web' },
    project: { id: 'p-1', slug: 'web', name: 'Web' },
    ip: '203.0.113.4',
    userAgent: 'Mozilla/5.0 (X11)',
    payload: {},
    ...over
})

const text = () => container.textContent ?? ''

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the Audit page in Thai', () => {
    it('says its rows, filters and details in Thai', async () => {
        await chooseLocale('th')
        server.permissions = ['audit.read']
        server.audit = [
            item(),
            item({
                id: 'a-2',
                action: 'config.revision.changes_requested',
                subject: { type: 'config_revision', id: 'rev-1', name: '#4' },
                payload: { reason: 'แก้ไขชนิด Release' }
            })
        ]

        await render('/audit')
        await settle()

        expect(container.querySelector('h1')?.textContent).toBe('Audit')
        expect(text()).toContain('Alex สร้างโปรเจกต์ Web')
        expect(text()).toContain('Alex ขอให้แก้ไข รุ่น #4')
        expect(container.querySelector('search')?.getAttribute('aria-label')).toBe('ตัวกรอง')
        expect(text()).toContain('ทุกโปรเจกต์')
        expect(text()).toContain('สิ่งที่ทำ')
        expect(text()).toContain('ทุกอย่าง')

        const details = [...container.querySelectorAll('button')].filter(
            (each) => each.textContent === 'รายละเอียด'
        )
        await act(async () => (details[1] as HTMLButtonElement).click())
        await settle()

        expect(text()).toContain('ผู้ดำเนินการ')
        expect(text()).toContain('เกี่ยวกับ')
        expect(text()).toContain('เวลา')
        expect(text()).toContain('ที่อยู่ IP')
        expect(text()).toContain('เบราว์เซอร์')
        expect(text()).toContain('เหตุผล')
        expect(text()).toContain('แก้ไขชนิด Release')
    })

    it('keeps the filters while the language is switched', async () => {
        await chooseLocale('th')
        server.permissions = ['audit.read']
        server.audit = [
            item(),
            item({
                id: 'a-2',
                action: 'run.started',
                subject: { type: 'run', id: 'run-1', name: '#12' },
                payload: { number: 12 }
            })
        ]

        const router = await render('/audit')
        await settle()

        const action = container.querySelectorAll('select')[1] as HTMLSelectElement
        await act(async () => {
            action.value = 'run.started'
            action.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()
        expect(router.state.location.search).toMatchObject({ action: 'run.started' })

        await chooseLocale('en', false)
        expect(container.querySelector('search')?.getAttribute('aria-label')).toBe('Filters')
        expect(container.querySelectorAll('select')[1]?.value).toBe('run.started')

        await chooseLocale('th')
        expect(container.querySelector('search')?.getAttribute('aria-label')).toBe('ตัวกรอง')
        expect(container.querySelectorAll('select')[1]?.value).toBe('run.started')
        expect(text()).toContain('Alex เริ่ม Run #12')
        expect(button('รายละเอียด')).toBeDefined()
    })

    it('says member removals and organization role changes in Thai', async () => {
        await chooseLocale('th')
        server.permissions = ['audit.read']
        server.audit = [
            item({
                action: 'org.member.removed',
                actor: { type: 'user', id: 'u-sam', name: 'Sam' },
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                project: null,
                payload: { role: 'member' }
            }),
            item({
                id: 'a-2',
                action: 'org.member.removed',
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                project: null,
                payload: { role: 'member' }
            }),
            item({
                id: 'a-3',
                action: 'org.member.role_changed',
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                project: null,
                payload: { before: 'admin,owner', after: 'member' }
            })
        ]

        await render('/audit')
        await settle()

        expect(text()).toContain('Sam ออกจากองค์กร')
        expect(text()).toContain('Alex นำ Sam ออกจากองค์กร')
        expect(text()).toContain('นำสมาชิกออก')
        expect(text()).toContain('Alex เปลี่ยนบทบาทในองค์กรของ Sam จาก ผู้ดูแล และ เจ้าของ เป็น สมาชิก')

        const details = [...container.querySelectorAll('button')].filter(
            (each) => each.textContent === 'รายละเอียด'
        )
        await act(async () => (details[2] as HTMLButtonElement).click())
        await settle()

        expect(text()).toContain('บทบาทก่อนเปลี่ยน')
        expect(text()).toContain('บทบาทหลังเปลี่ยน')
    })

    it('says loading in Thai', async () => {
        await chooseLocale('th')
        server.permissions = ['audit.read']
        server.audit = []
        let release = () => {}
        server.holdAudit = new Promise<void>((resolve) => {
            release = resolve
        })

        await render('/audit')
        await settle()

        expect(text()).toContain('กำลังโหลด Audit…')
        await act(async () => release())
        await settle()

        expect(text()).toContain('สิ่งที่คนทำจากนี้ไปจะแสดงที่นี่')
    })

    it('says the empty state in Thai', async () => {
        await chooseLocale('th')
        server.permissions = ['audit.read']
        server.audit = []

        await render('/audit')
        await settle()

        expect(text()).toContain('สิ่งที่คนทำจากนี้ไปจะแสดงที่นี่')
    })

    it('says a gone name in Thai', async () => {
        await chooseLocale('th')
        server.permissions = ['audit.read']
        server.audit = [item({ actor: { type: 'user', id: 'u-gone', name: null } })]

        await render('/audit')
        await settle()

        expect(text()).toContain('คนที่ไม่อยู่ที่นี่แล้ว สร้างโปรเจกต์ Web')
    })
})
