// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A finding of a check is drawn in the page's language, from the check itself to the lines a person reads.

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './api.ts'
import { browserCheck, located } from './draft-issues.ts'
import { chooseLocale } from './i18n.ts'
import { type Found, Problems } from './pages/problems.tsx'
import { Finding } from './said.tsx'
import { ErrorNote, Issues } from './ui.tsx'

let root: Root
let page: HTMLDivElement

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    page = document.body.appendChild(document.createElement('div'))
    root = createRoot(page)
})
afterEach(async () => {
    act(() => root.unmount())
    page.remove()
    await chooseLocale('en', false)
    vi.unstubAllGlobals()
})

const render = (node: ReactNode) => act(() => root.render(node))
const thai = () => act(() => chooseLocale('th', false))
/** The English left in a page of another language. */
const english = () => [...page.querySelectorAll('[lang="en"]')].map((each) => each.textContent)

const unknownField = () =>
    browserCheck({
        schemaVersion: 1,
        colour: 'red',
        project: { slug: 'docs', name: 'Docs' },
        environments: [{ id: 'production', name: 'Production' }],
        releaseTypes: [
            {
                id: 'site',
                name: 'Site',
                detection: { sources: [{ kind: 'manual' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ]
    })

describe('a finding the browser makes itself', () => {
    it('is its own English to an English reader', () => {
        render(<Issues title="To fix" issues={unknownField()} />)

        expect(page.querySelector('li')?.textContent).toBe('colour Unknown field `colour` (CFG-101)')
        expect(english()).toEqual([])
    })

    it('is read in Thai, with its code and place as they are', async () => {
        await thai()
        render(<Issues title="To fix" issues={unknownField()} />)

        expect(page.querySelector('li')?.textContent).toBe(
            'colour ไม่รู้จักฟิลด์ `colour` ลบออกหรือแก้ชื่อให้ถูก (CFG-101)'
        )
        expect(english()).toEqual([])
    })

    // Beside a field, what stands between backticks is code in either language.
    it('keeps its names as code beside a field', async () => {
        await thai()
        render(<Problems found={located({}, unknownField())} />)

        expect(page.querySelector('code')?.textContent).toBe('colour')
        expect(page.querySelector('.fault')?.textContent).toContain('ไม่รู้จักฟิลด์ colour')
    })
})

// The longest of them: one sentence whose ending goes by two things, each chosen in Thai as in English.
describe('the advice about a way in that Grant does not detect yet', () => {
    it.each([
        [[], 'จึงไม่มีอะไรสร้าง Release ของ site ได้ เพิ่มแหล่ง api เพื่อให้ CI แจ้งผ่าน API หรือเพิ่มแหล่ง manual'],
        [[{ kind: 'manual' }], 'สร้าง Release ของ site เอง หรือเพิ่มแหล่ง api'],
        [[{ kind: 'api' }, { kind: 'manual' }], 'ให้ CI แจ้ง Release ของ site ผ่าน API หรือสร้างเอง'],
        [[{ kind: 'manual' }, { kind: 'api', workflow: 'a.yml' }], 'หรือเอา workflow ออกจากแหล่ง api']
    ])('is said in Thai beside %j', async (others, expected) => {
        const issues = browserCheck({
            schemaVersion: 1,
            project: { slug: 'docs', name: 'Docs' },
            sources: [{ id: 'repo', connection: '${CONNECTION}', kind: 'github', repo: 'acme/docs' }],
            environments: [{ id: 'production', name: 'Production' }],
            releaseTypes: [
                {
                    id: 'site',
                    name: 'Site',
                    detection: { sources: [{ kind: 'scm_tag', source: 'repo' }, ...others] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ]
        }).filter((issue) => issue.code === 'CFG-714')

        await thai()
        render(<Problems found={located({}, issues)} />)

        expect(page.querySelector('.fault')?.textContent).toContain(expected)
        expect(english()).toEqual([])
    })
})

describe('a finding with a sentence this page cannot word', () => {
    const quoted = {
        code: 'CFG-103',
        severity: 'error' as const,
        message: 'Header 1 of headers (a name of 3 characters): Not a `header` value',
        words: {
            message: [
                { id: 'config.header_at', params: { at: 1, length: 3 } },
                { english: 'Not a `header` value' }
            ]
        }
    }

    it('says what it can in Thai and marks the rest as English', async () => {
        await thai()
        render(<Problems found={[quoted]} />)

        expect(page.querySelector('.fault')?.textContent).toContain(
            'Header ลำดับที่ 1 ใน headers (ชื่อยาว 3 อักขระ): Not a header value'
        )
        expect(english()).toEqual(['Not a header value'])
    })

    it('is marked as English whole where it has no words', async () => {
        await thai()
        render(<Finding issue={{ message: 'No channel is set.' }} />)

        expect(english()).toEqual(['No channel is set.'])
    })

    // The page's own sentences are in its language already.
    it('leaves the page’s own message unmarked', async () => {
        const own: Found = { code: 'invalid-0', severity: 'error', message: 'ตรวจค่านี้', own: true }
        await thai()
        render(<Problems found={[own]} />)

        expect(english()).toEqual([])
    })

    it('says where it was found before it', async () => {
        const [issue] = unknownField()
        await thai()
        render(<Problems found={[{ ...(issue as Found), lead: 'Route “a”' }]} />)

        expect(page.querySelector('.fault')?.textContent).toContain('Route “a”: ไม่รู้จักฟิลด์ colour')
    })
})

describe('a refusal that names its sentence as a connector does', () => {
    it('is drawn in parts in Thai, the English one marked', async () => {
        const words = { message: [{ id: 'github.lookup_token_refused' }, { english: 'Not Found' }] }
        const error = new ApiError(502, 'provider.failed', 'GitHub refused it. Not Found', undefined, {
            words
        })
        await thai()
        render(<ErrorNote error={error} />)

        expect(page.textContent).toContain('GitHub ไม่รับ installation token')
        expect(english()).toEqual(['Not Found'])
    })
})
