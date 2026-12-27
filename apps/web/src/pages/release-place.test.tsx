// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// One environment's buttons: which looks like the main one, what is said of each, and why one cannot be
// pressed.

import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionOffer, ActionPlace } from '../api.ts'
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

afterEach(() => {
    act(() => root.unmount())
    container.remove()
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

        expect(container.querySelector('h4')?.textContent).toBe('Production (protected)')
        expect(buttons().map((each) => each.textContent)).toEqual(['ota', 'build', 'secret'])
        expect(text()).toContain('Recommended: a patch release')
        expect(text()).toContain('Warning: This takes an hour.')
        expect(text()).toContain('Needs 2 approvals before it runs.')
        expect(text()).toContain('Needs a passkey confirmation from the last 5 minutes.')
        expect(text().split('Hidden from others')).toHaveLength(2)
        expect(text()).toContain('secretHidden from others')
        expect(main().map((each) => each.textContent)).toEqual(['ota'])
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
})
