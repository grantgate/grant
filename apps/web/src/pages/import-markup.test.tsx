// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Text of an imported file is shown as characters, never read as markup, in both languages.

import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import { container, render, scriptedPages, server, settle } from './project-pages.fixtures.tsx'

scriptedPages()

const hostile = 'Ship <strong>safe</strong><link>x</link>'

const templateExport = {
    kind: 'grant.template',
    exportVersion: 1,
    grantVersion: '0.1.0',
    metadata: {
        id: 'container-web-app',
        name: 'Container web app',
        version: '1.0.0',
        description: 'An image your CI builds.'
    },
    docs: { summary: 'Deploy to staging.' },
    placeholders: {},
    secrets: [],
    document: {}
}

const checked = {
    kind: 'grant.template',
    metadata: { id: 'web-app', name: 'Web app', version: '1.0.0', description: hostile },
    docs: { summary: hostile },
    project: { slug: 'template', name: 'Template' },
    placeholders: [],
    secrets: [{ name: hostile, description: hostile }],
    errors: [],
    warnings: [],
    risks: {
        executors: [
            {
                action: 'ship',
                label: hostile,
                kind: hostile,
                target: hostile,
                environments: [hostile],
                danger: false
            }
        ],
        hosts: [hostile],
        runners: [{ action: 'ship', roles: [hostile], users: [], groups: [] }],
        unconfirmed: [{ action: hostile, environment: hostile }],
        approvers: [{ scope: 'action', id: hostile, roles: [hostile], users: [], groups: [] }],
        remoteOptions: [{ action: hostile, input: hostile, path: hostile, connection: hostile }],
        webhooks: [{ channel: hostile, secret: hostile }],
        hidingRules: [{ rule: hostile, hides: [hostile] }]
    },
    document: {}
}

describe('text from a file on the import page', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('is shown exactly, not parsed as markup, in English and in Thai', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked
        await render('/import?template=container-web-app')
        await settle()

        // Each sentence whole, with what the file holds in it as it was written.
        const says = (sentences: readonly string[]) => {
            const text = container.textContent
            for (const sentence of sentences) expect(text).toContain(sentence)
            expect(container.querySelector('link')).toBeNull()
            expect([...container.querySelectorAll('strong')].map((each) => each.textContent)).not.toContain(
                'safe'
            )
        }
        says([
            `Template Web app 1.0.0: ${hostile}`,
            `Secret ${hostile}: ${hostile}`,
            `${hostile}: ${hostile}, ${hostile} in ${hostile}.`,
            `${hostile} runs in protected ${hostile} without asking to confirm.`,
            `Who may approve button ${hostile}: role ${hostile}.`,
            `Input ${hostile} of ${hostile} loads its options from ${hostile} on the host of connection ${hostile}.`,
            `Channel ${hostile} posts to the URL kept in secret ${hostile}.`,
            `Rule ${hostile} can hide ${hostile}.`
        ])

        await chooseLocale('th')
        await settle()
        says([
            `Template Web app 1.0.0: ${hostile}`,
            `Secret ${hostile}: ${hostile}`,
            `${hostile}: ${hostile}, ${hostile} ใน ${hostile}`,
            `${hostile} รันใน ${hostile} ที่ได้รับการป้องกันโดยไม่ขอให้ยืนยัน`,
            `คนที่อนุมัติ ปุ่ม ${hostile} ได้: บทบาท ${hostile}`,
            `Input ${hostile} ของ ${hostile} โหลดตัวเลือกจาก ${hostile} บนโฮสต์ของ Connection ${hostile}`,
            `Channel ${hostile} ส่งไปยัง URL ที่เก็บใน Secret ${hostile}`,
            `Rule ${hostile} ซ่อน ${hostile} ได้`
        ])
    })
})
