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

export const known: Known[] = []
