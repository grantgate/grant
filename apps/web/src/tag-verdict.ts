// SPDX-License-Identifier: Apache-2.0
// What announcing a tag comes to for one release type, whatever branch the build is from. The tag tester asks
// the server without a branch: the types that take the tag then are in the answer, and their branch lists say
// the rest, read as the server reads them (`readType` and `decideMatch` in core, which a test holds this to).

import { globMatches } from '@grantgate/expression'
import type { TestedTag } from './api.ts'

/**
 * `takes`: with no branch named, announcing gives the tag to this type. `depends`: only some branches do.
 * `not`: no build of it goes to this type. `refused`: it goes to none, because of how the types are set.
 */
export type Verdict = 'takes' | 'not' | 'refused' | 'depends'

/** Who has a tag that several types take, by the listed branches that tell them apart. */
export interface BranchSplit {
    /** Each type that alone has it from some listed branches, with those. */
    from: { type: string; branches: string[] }[]
    /** The type that has it from a branch that no list names. */
    elsewhere?: string
    /** Listed branches from which it is refused, as it is with no branch named. */
    refused: string[]
}

/**
 * Why no build's branch can match a glob: a branch has no space in its name, and a ref is read as the name
 * after `refs/heads/`, a tag ref as no branch at all.
 */
export const neverMatches = (glob: string): 'space' | 'ref' | undefined =>
    /\s/.test(glob) ? 'space' : /^refs\/(heads|tags)\//.test(glob) ? 'ref' : undefined

/**
 * What stands for a `*` in an example of a branch: `~` is in no branch's name, so another list matches it only
 * by stars of its own, and it is longer than a run of `?` would be.
 */
const ANY = '~'.repeat(16)
/** A branch that a glob matches; `**` stands for more than one level of the name. */
const example = (glob: string) =>
    glob
        // A class by its first character; a negated one by `~`.
        .replace(/\[([!^]?)(.)[^\]]*\]/g, (_, not, first) => (not ? '~' : first))
        .replace(/\?/g, '~')
        .replace(/\*\*/g, `${ANY}/${ANY}`)
        .replace(/\*/g, ANY)

export function tagVerdict(
    answer: TestedTag,
    id: string,
    branchesOf: (type: string) => readonly string[]
): { verdict: Verdict; split?: BranchSplit } {
    // Refused as ambiguous with no branch named, where a branch may still tell the types apart.
    if (answer.refusal?.code !== 'release.ambiguous_type') {
        const own = answer.types.find((each) => each.type === id)
        // A type that cannot be read refuses the tag for all; else one that refuses it too says why itself.
        const refused = answer.refusal && (!own?.refusal || answer.refusal.code === 'release.invalid_pattern')

        return { verdict: refused ? 'refused' : answer.type === id ? 'takes' : 'not' }
    }

    const takers = answer.types.filter((each) => !each.refusal).map((each) => each.type)
    /** The one type that has the tag from a branch, or null where it is refused. */
    const from = (branch: string) => {
        try {
            const has = takers.filter((type) => {
                const globs = branchesOf(type)
                return globs.length === 0 || globs.some((glob) => globMatches(branch, glob))
            })

            return has.length === 1 ? (has[0] as string) : null
        } catch {
            // A glob that cannot be read refuses the tag, whichever type has it.
            return null
        }
    }
    const split: BranchSplit = { from: [], refused: [] }

    for (const glob of new Set(takers.flatMap(branchesOf))) {
        // Nothing comes from it, so there is nothing to say of it here: the Branches box says so.
        if (neverMatches(glob)) continue
        const type = from(example(glob))

        if (type === null) split.refused.push(glob)
        else {
            const has = split.from.find((each) => each.type === type)
            if (has) has.branches.push(glob)
            else split.from.push({ type, branches: [glob] })
        }
    }
    // With a slash and without: `*` matches no slash.
    const elsewhere = [ANY, `${ANY}/${ANY}`]
        .map(from)
        .find((type) => type !== null && branchesOf(type).length === 0)
    if (elsewhere) split.elsewhere = elsewhere

    if (split.from.some((each) => each.type === id) || split.elsewhere === id) {
        return { verdict: 'depends', split }
    }

    return split.from.length || split.elsewhere ? { verdict: 'not', split } : { verdict: 'refused' }
}
