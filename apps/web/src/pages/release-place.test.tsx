// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// One environment's buttons: which looks like the main one, what is said of each, and why one cannot be
// pressed.

import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionOffer, ActionPlace } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import { Place } from './release-place.tsx'

const offer = (id: string, patch: Partial<ActionOffer> = {}): ActionOffer => ({
    id,
    label: id,
    style: 'default',
    dangerous: false,
    recommended: false,
    recommendReason: null,
    warnings: [],
    inputs: [],
    confirm: null,
    reasonRequired: false,
    stepUp: false,
    approvalsRequired: 0,
    blocked: null,
    ...patch
})
const production = (...actions: ActionOffer[]): ActionPlace => ({
    environment: { id: 'production', name: 'Production', protected: true, color: 'amber', order: 1 },
    lastSucceeded: null,
    blocked: null,
    actions
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
})

afterEach(async () => {
    act(() => root.unmount())
    container.remove()
    await chooseLocale('en', false)
})

async function show(place: ActionPlace, patch: Partial<ComponentProps<typeof Place>> = {}) {
    await act(async () =>
        root.render(
            <Place
                place={place}
                held={false}
                focus={null}
                onFocused={() => {}}
                onPress={() => {}}
                {...patch}
            />
        )
    )
}

const buttons = () => [...container.querySelectorAll('button')]
/** The buttons that look like the page's main one. */
const main = () => buttons().filter((each) => each.classList.contains('btn--main'))
const text = () => container.textContent ?? ''

describe('an environment of the action panel', () => {
    it('shows its actions in the order given, with what is to be known of each', async () => {
        await show(
            production(
                offer('ota', { recommended: true, recommendReason: 'a patch release' }),
                offer('build', {
                    style: 'primary',
                    warnings: [{ ruleId: 'w', reason: 'This takes an hour.' }],
                    approvalsRequired: 2,
                    stepUp: true
                }),
                offer('secret', { hidden: true })
            )
        )

        expect(container.querySelector('h3')?.textContent).toBe('Production (protected)')
        expect(buttons().map((each) => each.textContent)).toEqual(['ota', 'build', 'secret'])
        expect(text()).toContain('Recommended: a patch release')
        expect(text()).toContain('Warning: This takes an hour.')
        expect(text()).toContain('Needs 2 approvals before it runs.')
        expect(text()).toContain('Needs a passkey confirmation from the last 5 minutes.')
        expect(text().split('Hidden from others')).toHaveLength(2)
        expect(text()).toContain('secretHidden from others')
        expect(main().map((each) => each.textContent)).toEqual(['ota'])
    })

    it('says what its gate asks or refuses in Thai', async () => {
        await chooseLocale('th')
        const gate = () => container.querySelector('.place__gate')?.textContent
        const blocked = (code: 'run.freeze_active' | 'run.lock_conflict') =>
            offer('x', {
                blocked:
                    code === 'run.freeze_active'
                        ? { code, title: 'Blocked', detail: 'Stop.', freezeReason: null, freezeEndsAt: null }
                        : {
                              code,
                              title: 'Blocked',
                              detail: 'Stop.',
                              holder: { id: 'h', number: 1, status: 'running' }
                          }
            })

        await show(production(offer('a', { approvalsRequired: 2 })))
        expect(gate()).toBe('ต้องได้รับอนุมัติ 2 ครั้ง')
        // The shield, for a screen reader.
        expect(container.querySelector('h3')?.textContent).toBe('Production (ได้รับการป้องกัน)')

        await show(production(blocked('run.freeze_active')))
        expect(gate()).toBe('อยู่ระหว่าง Freeze')

        await show(production(blocked('run.lock_conflict')))
        expect(gate()).toBe('ล็อก')

        await show(production(blocked('run.freeze_active'), blocked('run.lock_conflict')))
        expect(gate()).toBe('ตอนนี้ยังรันอะไรไม่ได้ที่นี่')

        await show(production(offer('a')))
        expect(gate()).toBe('เปิด')
    })

    it('says in Thai what the server names, and marks the English it does not as English', async () => {
        await chooseLocale('th', false)
        const rerun = {
            code: 'run.rerun_not_allowed' as const,
            title: 'Rerun not allowed',
            detail: 'Run #4 counts.',
            words: { id: 'run.rerun_not_allowed.after', params: { number: 4 } },
            blockedBy: { id: 'r', number: 4, status: 'succeeded' as const }
        }
        const unknown = {
            code: 'run.unavailable' as const,
            title: 'Action unavailable',
            detail: 'Newer words.'
        }

        await show(
            production(
                offer('ship', {
                    blocked: rerun,
                    warnings: [
                        { ruleId: 'mine', reason: 'Ask Kim first.' },
                        {
                            ruleId: 'grant',
                            reason: 'Rule "slow" matched',
                            words: { id: 'rule.matched', params: { name: 'slow' } }
                        }
                    ]
                }),
                offer('old', { blocked: unknown })
            )
        )

        expect(text()).toContain('รันซ้ำไม่ได้ ')
        expect(text()).toContain('Run #4')
        expect(text()).not.toContain('Rerun not allowed')
        expect(text()).toContain('Rule "slow" ตรงเงื่อนไข')
        expect(text()).toContain('Ask Kim first.')
        const english = [...container.querySelectorAll('[lang="en"]')].map((each) => each.textContent)
        // Not the writer's own words: nothing says which language those are in.
        expect(english).toEqual(['Action unavailable.', 'Newer words.'])
    })

    it('names a gate that is shut for a place in the language shown', async () => {
        const blocked = {
            code: 'run.policy_unavailable' as const,
            title: 'Calendar policy could not be evaluated',
            detail: 'Ask an administrator.',
            words: { id: 'run.policy_unavailable.ask' }
        }
        await show({ ...production(), blocked })
        expect(text()).toContain('Calendar policy could not be evaluated. Ask an administrator.')

        await act(async () => void (await chooseLocale('th', false)))

        expect(text()).toContain('อ่านปฏิทินของ Environment ไม่ได้')
        expect(text()).not.toContain('Calendar policy')
        expect(container.querySelector('[lang="en"]')).toBeNull()
    })

    it('never gives a dangerous action the main button', async () => {
        await show(
            production(
                offer('drop', { dangerous: true, recommended: true }),
                offer('wipe', { style: 'danger', recommended: true }),
                offer('ship', { style: 'primary' })
            )
        )

        expect(main().map((each) => each.textContent)).toEqual(['ship'])
    })

    it('says in words why a button cannot be pressed', async () => {
        const blocked = (id: string, why: ActionOffer['blocked']) => offer(id, { blocked: why })
        await show(
            production(
                blocked('ruled', {
                    code: 'run.rule_blocked',
                    title: 'A project rule blocks this action',
                    detail: 'Choose another action.',
                    reasons: [{ ruleId: 'r', reason: 'Patch releases only.' }]
                }),
                blocked('broken', {
                    code: 'run.unavailable',
                    title: 'Action unavailable',
                    detail: 'Its condition could not be evaluated.'
                }),
                blocked('frozen', {
                    code: 'run.freeze_active',
                    title: 'Releases are frozen',
                    detail: 'Wait for the freeze to end.',
                    freezeReason: 'Weekend freeze',
                    freezeEndsAt: '2026-12-28T01:00:00.000Z'
                }),
                blocked('locked', {
                    code: 'run.lock_conflict',
                    title: 'Another run holds the lock',
                    detail: 'Wait until it ends.',
                    holder: { id: 'h', number: 4, status: 'awaiting_approval' }
                }),
                blocked('again', {
                    code: 'run.rerun_not_allowed',
                    title: 'Already run',
                    detail: 'Announce a new build.',
                    blockedBy: { id: 'b', number: 2, status: 'succeeded' }
                })
            )
        )

        expect(text()).toContain('A project rule blocks this action. Choose another action.')
        expect(text()).toContain('Patch releases only.')
        expect(text()).toContain('Action unavailable. Its condition could not be evaluated.')
        expect(text()).toContain('Weekend freeze · Frozen until ')
        expect(text()).toContain('Run #4 is waiting for approval.')
        expect(text()).toContain('Run #2 has succeeded.')
        for (const each of buttons()) {
            expect(each.disabled).toBe(true)
            const described = container.querySelector(`#${each.getAttribute('aria-describedby')}`)
            expect(described?.textContent).toBeTruthy()
        }
    })

    it('leaves a missing permission to the panel to say', async () => {
        const viewer = {
            code: 'auth.forbidden' as const,
            permission: 'action.run' as const,
            title: 'You cannot run actions',
            detail: 'Ask a project admin for the runner role.'
        }
        await show(production(offer('ship', { blocked: viewer })))

        expect(buttons()[0]?.disabled).toBe(true)
        expect(buttons()[0]?.getAttribute('aria-describedby')).toBe('actions-forbidden')
        expect(text()).not.toContain(viewer.detail)
    })

    it('says why nothing can be offered in it', async () => {
        await show({
            ...production(),
            blocked: {
                code: 'run.policy_unavailable',
                title: 'Grant cannot judge this environment',
                detail: 'Ask a project builder to fix its freeze window.'
            }
        })

        expect(text()).toContain('Grant cannot judge this environment. Ask a project builder')
    })

    it('passes a press on, and takes none while held', async () => {
        const onPress = vi.fn()
        const ship = offer('ship')
        await show(production(ship), { onPress })
        await act(async () => buttons()[0]?.click())
        expect(onPress).toHaveBeenCalledExactlyOnceWith(ship)

        await show(production(ship), { onPress, held: true })

        expect(buttons()[0]?.disabled).toBe(true)
    })

    it('gives the focus back to an action’s button, or to the action where that cannot hold it', async () => {
        const onFocused = vi.fn()
        await show(production(offer('ship'), offer('wipe')), { focus: 'wipe', onFocused })
        expect(document.activeElement?.textContent).toBe('wipe')
        expect(onFocused).toHaveBeenCalledOnce()

        await show(production(offer('ship')), { focus: 'ship', held: true, onFocused })

        expect(document.activeElement?.tagName).toBe('LI')
    })

    it('shows the form given in place of its buttons', async () => {
        await show(production(offer('ship')), { children: <p>The form.</p> })

        expect(text()).toContain('The form.')
        expect(buttons()).toHaveLength(0)
    })

    it('has the gate that says what it asks for, and none beside an upright line', async () => {
        const place = production(offer('ship', { approvalsRequired: 1 }))
        await show(place)
        expect(container.querySelector('.place__gate')?.textContent).toBe('Needs 1 approval')

        await show(place, { layout: { beside: true } })
        expect(container.querySelector('.place__gate')).toBeNull()
    })

    it('says how this release’s newest run there stands, or that there is none', async () => {
        const run = {
            id: 'r-7',
            number: 7,
            status: 'failed' as const,
            action: { id: 'ship', label: 'Ship' },
            environment: { id: 'production', name: 'Production' },
            releaseRevision: 2,
            requester: { id: 'u-1', name: 'Alice' },
            createdAt: new Date(Date.now() - 120_000).toISOString(),
            external: null
        }
        await show(production(), { latest: run })
        expect(container.querySelector('.place__state')?.textContent).toBe(
            'FailedRun #7 Ship · 2 minutes ago, Alice'
        )

        await show(production(), { latest: run, build: 3, now: Date.now() + 60_000 })
        expect(container.querySelector('.place__state')?.textContent).toBe(
            'FailedRun #7 Ship · of build 2 · 3 minutes ago, Alice'
        )

        await show(production(), { latest: null })
        expect(container.querySelector('.place__state')?.textContent).toBe('This release has not run here.')

        await show(production())
        expect(container.querySelector('.place__state')).toBeNull()
    })

    it('says there is nothing to press where it has no action', async () => {
        await show(production())

        expect(text()).toContain('Nothing to press here')
    })

    it('is plain, with no field and no gate, where it is no environment', async () => {
        await show({ ...production(offer('notes')), environment: null })

        expect(container.querySelector('section[aria-label="No environment"] h3')?.textContent).toBe(
            'No environment'
        )
        expect(container.querySelector('.field, .place__gate')).toBeNull()
        expect(buttons().map((each) => each.textContent)).toEqual(['notes'])
    })

    describe('with ten actions or more', () => {
        const many = (patch: (at: number) => Partial<ActionOffer> = () => ({})) =>
            production(...Array.from({ length: 13 }, (_, at) => offer(`action ${at + 1}`, patch(at))))
        const names = () => buttons().map((each) => each.textContent)
        const press = (label: string) =>
            act(async () =>
                buttons()
                    .find((each) => each.textContent === label)
                    ?.click()
            )
        const look = (value: string) =>
            act(async () => {
                const box = container.querySelector('input[type="search"]') as HTMLInputElement
                const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
                native?.set?.call(box, value)
                box.dispatchEvent(new Event('input', { bubbles: true }))
            })

        it('keeps the field while the list it searches shrinks, so nothing stays hidden', async () => {
            await show(many())
            await press('9 more')
            await look('action 1')
            const fewer = many()
            fewer.actions = fewer.actions.slice(0, 6)

            await show(fewer)
            expect(container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('action 1')
            await look('')
            expect(names()).toEqual(['Close', ...fewer.actions.map((each) => each.label)])

            await press('Close')
            expect(container.querySelector('input[type="search"]')).toBeNull()
            expect(names()).toEqual(fewer.actions.map((each) => each.label))
            // With no button left that opens it, the focus goes to the first action.
            expect(document.activeElement?.textContent).toBe('action 1')
        })

        it('moves the focus to the field as it opens, and back to the button as it closes', async () => {
            await show(many())

            await press('9 more')
            expect(document.activeElement).toBe(container.querySelector('input[type="search"]'))

            await press('Close')
            expect(document.activeElement?.textContent).toBe('9 more')
        })

        it('shows four and the rest on asking, with a field to find one', async () => {
            await show(
                many((at) =>
                    at === 9
                        ? {
                              blocked: {
                                  code: 'run.unavailable',
                                  title: 'Unavailable',
                                  detail: 'Not now.'
                              }
                          }
                        : {}
                )
            )
            expect(names()).toEqual([
                'action 1',
                'action 2',
                'action 3',
                'action 4',
                '9 more, 1 cannot be run now'
            ])

            await press('9 more, 1 cannot be run now')
            expect(names()).toHaveLength(14)
            expect(container.querySelector('label')?.textContent).toBe('Find one of 13 actions')

            await look('ACTION 1')
            expect(names()).toEqual(['Close', 'action 1', 'action 10', 'action 11', 'action 12', 'action 13'])

            await look('nothing')
            expect(text()).toContain('No action has that name.')

            await press('Close')
            expect(names()).toHaveLength(5)
        })

        it('never folds away an action whose press may have started a run', async () => {
            await show(many(), { unconfirmed: (id) => id === 'action 12' })

            expect(names()).toEqual(['action 1', 'action 2', 'action 3', 'action 4', 'action 12', '8 more'])
        })

        it('unfolds to give the focus back to one of those folded away', async () => {
            const onFocused = vi.fn()
            await show(many(), { focus: 'action 9', onFocused })

            expect(document.activeElement?.textContent).toBe('action 9')
            expect(onFocused).toHaveBeenCalledOnce()
        })

        it('has no folding for fewer than ten', async () => {
            await show(production(...Array.from({ length: 9 }, (_, at) => offer(`a${at}`))))

            expect(names()).toHaveLength(9)
        })
    })
})
