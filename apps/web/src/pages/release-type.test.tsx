// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// One release type (04 §8): how its releases arrive, which tags it takes and how a version is read.
import { parseConfig } from '@grantgate/config-model'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import {
    asStored,
    draftAt,
    refetchDraft,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()
movedClock()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const base = {
    id: 'mobile',
    name: 'Mobile',
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: 'mobile-v*' } }
}
/** Publishes a type as the server stores it, and gives that: what the next draft starts from. */
const published = (type: unknown) => {
    const document = asStored({ ...starter, releaseTypes: [type] })
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }

    return document.releaseTypes[0]
}
const open = async (type: unknown = base) => {
    server.draft = draftAt(1, { ...starter, releaseTypes: [type] })
    return render('/projects/web/configure/release-types/mobile')
}

const main = () => window.document.querySelector('main') as HTMLElement
const page = () => main().textContent ?? ''
const field = <Element extends HTMLElement = HTMLInputElement>(label: string) => {
    const found = [...main().querySelectorAll('label')].find((each) => each.textContent === label)
    if (!found?.control) throw new Error(`No field "${label}" in: ${page()}`)
    return found.control as Element
}
const button = (label: string) =>
    [...main().querySelectorAll('button')].find((each) => each.textContent === label)
const click = async (target: HTMLElement | undefined) => {
    if (!target) throw new Error(`Nothing to press in: ${page()}`)
    await act(async () => target.click())
    await settle()
}
const focus = async (target: HTMLElement) => {
    await act(async () => target.focus())
}
const typed = async () => {
    await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 1500)))
    await settle()
}
const fill = async (label: string, value: string) => {
    await type(field<HTMLInputElement | HTMLTextAreaElement>(label), value)
    await typed()
}
const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { releaseTypes: any[] } } | undefined)?.document
        .releaseTypes[0]

describe('how releases arrive', () => {
    it('adds and takes off a way, and says when nothing brings one in', async () => {
        await open()

        await click(field('People make them by hand'))
        expect(saved().detection).toEqual({ sources: [{ kind: 'api' }, { kind: 'manual' }] })

        await click(field('CI announces them'))
        await click(field('People make them by hand'))
        // Nothing written is what no source means.
        expect(saved().detection).toEqual({})
        expect(page()).toContain('Nothing brings one in.')
        expect(page()).toContain('has no detection source')
    })

    it('keeps what nothing sends as it is, and takes a narrowing name off when asked', async () => {
        const other = { kind: 'scm_tag', source: 'repo' }
        await open({ ...base, detection: { sources: [other, { kind: 'api', workflow: 'build.yml' }] } })

        // The check says it of that way, so the note is not said beside it.
        expect(page()).toContain('Grant does not detect releases from scm_tag yet')
        expect(page()).not.toContain('Also set in the JSON')
        expect(page()).toContain('so it takes no release')
        expect(field('CI announces them').checked).toBe(true)

        await click(button('Take those names off'))

        expect(saved().detection.sources).toEqual([other, { kind: 'api' }])
        expect(page()).not.toContain('so it takes no release')
    })

    it('puts what is published of a way back where it stood', async () => {
        const type_ = {
            ...base,
            detection: { sources: [{ kind: 'api', conclusion: ['success'] }, { kind: 'manual' }] }
        }
        const stored = published(type_)
        await open(stored)

        await click(field('CI announces them'))
        expect(saved().detection.sources).toEqual([stored?.detection.sources[1]])
        await click(field('CI announces them'))

        expect(saved()).toEqual(stored)
    })

    it('brings back what a way had here, though nothing is published of it', async () => {
        const sources = [{ kind: 'manual' }, { kind: 'api', workflow: 'build.yml' }]
        await open({ ...base, detection: { sources } })

        await click(field('CI announces them'))
        await click(field('CI announces them'))

        expect(saved().detection.sources).toEqual(sources)
    })

    it('puts a way the draft was left without back where it is published', async () => {
        const sources = [{ kind: 'api' }, { kind: 'manual' }]
        const stored = published({ ...base, detection: { sources } })
        // As the page finds it after a reload: nothing here ever unticked it.
        await open({ ...stored, detection: { sources: [stored?.detection.sources[1]] } })

        await click(field('CI announces them'))

        expect(saved()).toEqual(stored)
    })

    it('names what is set in the JSON where the check cannot warn of it', async () => {
        await open({
            ...base,
            // A draft with a mistake of shape is not looked at for what nothing reads.
            name: 7,
            detection: { sources: [{ kind: 'scm_tag' }, { kind: 5 }] },
            matching: { ...base.matching, paths: ['apps/**'] }
        })

        expect(page()).toContain('Also set in the JSON: scm_tag.')
        expect(page()).not.toContain('Also set in the JSON: 5')
        expect(page()).toContain('Changed paths are set in the JSON.')
    })
})

describe('which tags', () => {
    it('writes the pattern and its kind, leaving out the kind that goes without saying', async () => {
        await open()

        await fill('Tags that are releases', 'ios-v*.*')
        expect(saved().matching).toEqual({ tagPattern: { value: 'ios-v*.*' } })

        await click(field('Regular expression'))
        expect(saved().matching.tagPattern).toEqual({ value: 'ios-v*.*', syntax: 'regex' })

        await click(field('With stars'))
        expect(saved().matching.tagPattern).toEqual({ value: 'ios-v*.*' })
    })

    it('says a wrong pattern at its field', async () => {
        await open({ ...base, matching: { tagPattern: { syntax: 'regex', value: 'v(\\d+' } } })

        const input = field('Tags that are releases')
        expect(input.getAttribute('aria-invalid')).toBe('true')
        expect(page()).toContain('This pattern cannot be used: missing closing )')
    })

    it('says in Thai why a pattern that Grant itself refuses cannot be read', async () => {
        await chooseLocale('th', false)
        const value = '(?:abcdefg){1000}'.repeat(15)
        await open({ ...base, matching: { tagPattern: { syntax: 'regex', value } } })

        expect(page()).toContain('ใช้ pattern นี้ไม่ได้: regex นี้ใหญ่เกินไป')
        expect(page()).not.toContain('Regex is too large')
        await chooseLocale('en', false)
    })

    it('says in Thai why a branch or a version pattern cannot be read', async () => {
        await chooseLocale('th', false)
        await open({
            ...base,
            matching: { ...base.matching, branches: ['release/['] },
            // One Grant refuses itself: of what RE2 refuses, only RE2's own reason is said.
            version: { scheme: 'regex', pattern: '(?:abcdefg){1000}'.repeat(15) }
        })

        expect(page()).toContain('ใช้ pattern นี้ไม่ได้: `release/[` ไม่ใช่ glob ที่ถูกต้อง')
        expect(page()).toContain('ใช้ pattern นี้ไม่ได้: regex นี้ใหญ่เกินไป')
        expect(page()).not.toContain('Regex is too large')
        expect(page()).not.toContain('is not a valid')
        await chooseLocale('en', false)
    })

    it('holds one that takes every tag, and keeps what was there before it was typed', async () => {
        await open()
        const input = field('Tags that are releases')

        // Typed over, a key at a time: what was there is what was there when the field was come to.
        await focus(input)
        await type(input, '')
        await typed()
        await type(input, '*')
        await typed()

        expect(page()).toContain('every tag that has no /')
        expect(page()).toContain('It is not in the draft yet.')
        expect(input.value).toBe('*')
        expect(saved().matching.tagPattern.value).toBe('')

        await click(button('Keep the earlier pattern'))
        expect(input.value).toBe('mobile-v*')
        expect(saved()).toEqual(base)

        await type(input, '*')
        await click(button('Take every tag without /'))
        expect(saved().matching.tagPattern).toEqual({ value: '*' })
        expect(page()).toContain('This pattern takes every tag that has no /.')

        await type(input, '**')
        await click(button('Take every tag'))
        expect(saved().matching.tagPattern).toEqual({ value: '**' })
        expect(page()).toContain('This pattern takes every tag.')
    })

    it('holds a change of kind that would take every tag, and goes back to the kind before it', async () => {
        await open({ ...base, matching: { tagPattern: { value: '.*' } } })

        await click(field('Regular expression'))

        expect(page()).toContain('It is not in the draft yet.')
        expect(sent('PUT', '/draft')).toHaveLength(0)

        await click(button('Keep the earlier pattern'))
        expect(field('With stars').checked).toBe(true)
        expect(page()).not.toContain('It is not in the draft yet.')
    })

    it('keeps the earlier one through coming back to the field while one is held', async () => {
        await open()
        const input = field('Tags that are releases')
        await focus(input)
        await type(input, '')
        await typed()
        await type(input, '*')
        await typed()

        await act(async () => input.blur())
        await focus(input)
        await click(button('Keep the earlier pattern'))

        expect(input.value).toBe('mobile-v*')
    })

    it('keeps what was last typed where the change of kind is what would take every tag', async () => {
        await open()
        const input = field('Tags that are releases')
        await focus(input)
        await type(input, '.*')
        await typed()
        await act(async () => input.blur())

        await click(field('Regular expression'))
        await click(button('Keep the earlier pattern'))

        expect(saved().matching.tagPattern).toEqual({ value: '.*' })
    })

    it('drops only the held one where the pattern has changed from elsewhere since', async () => {
        await open()
        const input = field('Tags that are releases')
        await focus(input)
        await type(input, '*')
        await settle()

        const theirs = { ...base, matching: { tagPattern: { value: 'theirs-v*' } } }
        server.draft = draftAt(2, { ...starter, releaseTypes: [theirs] })
        await refetchDraft()
        // Another held on top of theirs: what was there first is still not theirs to lose.
        await type(input, '**')
        await click(button('Keep the earlier pattern'))

        expect(input.value).toBe('theirs-v*')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('says that no branch matches one with a space around it, until it is written without', async () => {
        await open({ ...base, matching: { ...base.matching, branches: ['main '] } })
        expect(page()).toContain('“main ” has a space, which no branch name has, so it matches none.')

        await fill('Branches', 'main')

        expect(saved().matching.branches).toEqual(['main'])
        expect(page()).not.toContain('has a space,')
    })

    it.each(['refs/heads/main', 'main, develop'])(
        'says of %j that no build comes from a branch of that name',
        async (branch) => {
            await open({ ...base, matching: { ...base.matching, branches: [branch] } })

            expect(page()).toContain(`“${branch}” `)
            expect(page()).toContain(branch.startsWith('refs/') ? 'is a ref and not a branch' : 'has a space')
        }
    )

    it('says in the draft bar that one is held, and asks before the page is left', async () => {
        const router = await open()
        const asked = vi.fn(() => false)
        vi.stubGlobal('confirm', asked)

        await type(field('Tags that are releases'), '*')
        await settle()
        expect(window.document.body.textContent).toContain(
            'a tag pattern that takes every tag is waiting for your answer'
        )

        await waitInAct(() => void router.navigate({ to: '/' }))
        await settle()

        expect(asked).toHaveBeenCalled()
        expect(field('Tags that are releases').value).toBe('*')
    })

    it.each([[['main ', '']], [[' release/*']], [[1, 'a ']]])(
        'does not break on branches written as %j',
        async (branches) => {
            await open({ ...base, matching: { ...base.matching, branches } })

            expect(main().querySelector('h1')?.textContent).toBe('Mobile')
            expect(sent('PUT', '/draft')).toHaveLength(0)
        }
    )

    it('writes the branches that say something, one a line', async () => {
        await open()

        await fill('Branches', 'main\n release/* \n')
        expect(saved().matching.branches).toEqual(['main', 'release/*'])
        // The line being typed stays.
        expect(field<HTMLTextAreaElement>('Branches').value).toBe('main\n release/* \n')

        await fill('Branches', '')
        expect(saved().matching).toEqual({ tagPattern: { value: 'mobile-v*' } })
    })

    it('leaves paths as they are written, and says that nothing reads them', async () => {
        await open({ ...base, matching: { ...base.matching, paths: ['apps/**'] } })

        // Said by the check, and by it alone.
        expect(page()).toContain('Grant does not read paths yet')
        expect(page()).not.toContain('Changed paths are set in the JSON.')
        await fill('Tags that are releases', 'v*')
        expect(saved().matching.paths).toEqual(['apps/**'])
    })
})

describe('the version', () => {
    it('writes the scheme with its own setting, and leaves SemVer out', async () => {
        await open()
        expect(field('SemVer').checked).toBe(true)

        await click(field('CalVer'))
        expect(saved().version).toEqual({ scheme: 'calver' })
        await fill('CalVer format', 'YY.0M.MICRO')
        expect(saved().version).toEqual({ scheme: 'calver', calverFormat: 'YY.0M.MICRO' })

        await click(field('Your own expression'))
        expect(saved().version).toEqual({ scheme: 'regex' })
        expect(page()).toContain('as in v(?P<major>\\d+).')
        await fill('Version pattern', 'v(\\d+')
        expect(page()).toContain('This pattern cannot be used: missing closing )')

        await click(field('SemVer'))
        expect(saved()).toEqual(base)
    })

    it('loses nothing when a scheme is passed over', async () => {
        const version = { scheme: 'regex', pattern: 'v(?P<major>\\d+)' }
        await open({ ...base, version })

        await click(field('CalVer'))
        await fill('CalVer format', 'YY.MICRO')
        await click(field('SemVer'))
        await click(field('Your own expression'))
        expect(saved().version).toEqual(version)

        await click(field('CalVer'))
        expect(saved().version).toEqual({ scheme: 'calver', calverFormat: 'YY.MICRO' })
    })

    it('brings the published setting back with its scheme', async () => {
        const version = { scheme: 'calver', calverFormat: 'YYYY.MM' }
        const stored = published({ ...base, version })
        await open(stored)

        await click(field('No version'))
        await click(field('CalVer'))

        expect(saved().version).toEqual(version)
    })
})

describe('a draft that starts from what is published', () => {
    it('shows no default as one somebody chose', async () => {
        await open(published({ ...base, version: { scheme: 'calver' } }))

        expect(page()).not.toContain('set in the JSON')
        expect(field('CI announces them').checked).toBe(true)
        expect(field('With stars').checked).toBe(true)
        expect(field('CalVer format').value).toBe('')
        expect(field('CalVer format').placeholder).toBe('YYYY.MM.DD')
        expect(sent('PUT', '/draft')).toHaveLength(0)

        // Typed, it is shown as typed, the same as the default or not.
        await fill('CalVer format', 'YYYY.MM')
        await fill('CalVer format', 'YYYY.MM.DD')
        expect(field('CalVer format').value).toBe('YYYY.MM.DD')
    })

    it('comes back to what is published after every switch, and stays publishable', async () => {
        const stored = published(base)
        await open(stored)

        await click(field('People make them by hand'))
        await click(field('People make them by hand'))
        await click(field('CI announces them'))
        await click(field('CI announces them'))
        await click(field('Regular expression'))
        await click(field('With stars'))
        await click(field('CalVer'))
        await click(field('No version'))
        await click(field('SemVer'))
        await fill('Branches', 'main')
        await fill('Branches', '')
        await fill('Description', 'x')
        await fill('Description', '')

        expect(saved()).toEqual(stored)
        expect(parseConfig({ ...starter, releaseTypes: [saved()] }).issues).toEqual([])
    })
})

describe('what cannot be shown', () => {
    it.each([
        ['detection', { detection: 'api' }, 'How releases arrive'],
        ['the matching', { matching: 'v*' }, 'Which tags'],
        ['the tag pattern', { matching: { tagPattern: { value: 3 } } }, 'Tags that are releases'],
        ['the branches', { matching: { ...base.matching, branches: 'main' } }, 'Branches'],
        ['the version', { version: 'semver' }, 'Version'],
        ['the CalVer format', { version: { scheme: 'calver', calverFormat: 4 } }, 'CalVer format']
    ])('is left as it is where %s is of another kind', async (_, over, what) => {
        await open({ ...base, ...over })

        expect(page()).toContain(`${what} is written as something else in this draft.`)
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('shows a scheme the configuration does not take as it is written', async () => {
        await open({ ...base, version: { scheme: 'date' } })

        expect(page()).toContain('"date"')
    })

    it('can only be looked at by who may not configure', async () => {
        server.permissions = []
        published(base)
        await render('/projects/web/configure/release-types/mobile')

        expect(field('Name').closest('fieldset')?.disabled).toBe(true)
        expect(field('Tags that are releases').closest('fieldset')?.disabled).toBe(true)
        expect(page()).toContain('Tags like mobile-v* are its releases.')
    })

    it('is said in Thai', async () => {
        await chooseLocale('th', false)
        await open({ ...base, name: 7, detection: { sources: [{ kind: 'ci_run' }] } })

        expect(page()).toContain('ตั้งไว้ใน JSON ด้วย: ci_run แต่ Grant ยังตรวจจับ Release จากทางนี้ไม่ได้')
        expect(page()).toContain('อ่าน version จาก Tag อย่างไร')
        await chooseLocale('en', false)
    })
})
