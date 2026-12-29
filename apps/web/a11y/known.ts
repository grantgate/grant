// SPDX-License-Identifier: Apache-2.0
// What the check finds and is not mended yet. An entry that nothing matches fails the run, so that this list
// only gets shorter.

export interface Known {
    rule: string
    /** The whole selector axe names. */
    target: string
    /** Left out, any scene: for what stands in the frame of every page. */
    scene?: string
    locale: 'en' | 'th'
}

// The name of each of these buttons does not hold the words it shows, as a person who speaks to the computer
// says them (WCAG 2.5.3).
const rule = 'label-content-name-mismatch'
const leave = { rule, target: '.rounded-md', scene: 'organizations' }
const search = { rule, target: '.palette__open' }

export const known: Known[] = [
    { ...search, locale: 'en' },
    { ...search, locale: 'th' },
    { ...leave, locale: 'en' },
    { ...leave, locale: 'th' },
    { rule, target: 'button[aria-label="นำ Bob Stone ออกจากองค์กร"]', scene: 'members', locale: 'th' },
    { rule, target: 'button[data-remove="input"]', scene: 'action', locale: 'th' }
]
