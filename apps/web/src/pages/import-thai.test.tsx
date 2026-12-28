// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The import and template page in Thai: its labels, a missing connection, a refusal, and a switch while JSON is typed.

import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    alert,
    button,
    container,
    press,
    render,
    scriptedPages,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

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
        }
    ],
    secrets: [],
    document: {},
    errors: [],
    warnings: [],
    risks: {
        executors: [],
        hosts: [],
        unconfirmed: [],
        approvers: [],
        remoteOptions: [],
        webhooks: [],
        hidingRules: [],
        runners: []
    }
}

const GITHUB = {
    kind: 'github',
    name: 'GitHub',
    version: '0.0.0',
    capabilities: ['scm', 'executor'],
    executorKinds: ['github.workflow_dispatch'],
    connection: null
}

const source = () => container.querySelector('textarea.input--code') as HTMLTextAreaElement
const field = (name: string) =>
    [...container.querySelectorAll('label')]
        .find((label) => label.textContent?.includes(name))
        ?.querySelector('select, input, textarea') as HTMLSelectElement | undefined

describe('the import page in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says its labels in Thai, keeps typed JSON, and switches back', async () => {
        await chooseLocale('th')
        await render('/import')
        await settle()

        expect(container.querySelector('h1')?.textContent).toBe('นำเข้าโปรเจกต์')
        expect(container.textContent).toContain('ไฟล์ส่งออก ในรูปแบบ JSON')
        expect(container.textContent).toContain('หรือเปิดไฟล์:')
        expect(button('ตรวจหาปัญหา')).toBeDefined()
        await type(source(), '{"kind":"grant.project"}')

        await chooseLocale('en', false)
        await settle()
        expect(container.textContent).toContain('The export, as JSON')
        expect(container.textContent).toContain('Or open a file:')
        expect(button('Check')).toBeDefined()
        expect(source().value).toBe('{"kind":"grant.project"}')
    })

    it('says a missing connection in Thai', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked
        server.connectorKinds = [GITHUB]
        server.connections = []
        await chooseLocale('th')
        await render('/import?template=container-web-app')
        await settle()

        expect(container.textContent).toContain('องค์กรนี้ยังไม่มี Connection GitHub เว้นไว้ก่อนได้')
        expect(field('CONNECTION_GITHUB')).toBeDefined()
    })

    it('says a JSON number out of range in Thai', async () => {
        await chooseLocale('th')
        await render('/import')
        await settle()
        await type(source(), '{"v": 1e400}')
        await press('ตรวจหาปัญหา')

        expect(container.textContent).toContain('ตัวเลขอยู่นอกช่วง JSON ที่รองรับ')
        expect(container.textContent).toContain('ลองอีกครั้ง')
    })

    it('says why a template id is not one Grant ships, in Thai', async () => {
        await chooseLocale('th')
        await render('/import?template=Bad_Id')
        await settle()

        expect(alert()).toContain('Grant ไม่มี Template ที่ใช้ id')
        expect(alert()).toContain('โปรเจกต์')
        expect(alert()).not.toContain('is not one Grant ships')
    })
})
