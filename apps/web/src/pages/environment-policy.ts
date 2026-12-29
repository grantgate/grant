// SPDX-License-Identifier: Apache-2.0
// Writing one field of an environment's policies (03 §6.2). A field that is emptied goes, and so does every
// part it leaves with nothing in it, unless the published environment has that part written so.

import { isObject, keyOf, member, type Step, valueAt } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { environmentItems, type Item } from '../environment-facts.ts'
import type { Builder } from './configure.tsx'

export const publishedEnvironment = (builder: Builder, environment: Item) =>
    environmentItems(builder.published).find((each) => each.id === environment.id)

/** `path` is inside `policies`; an undefined value removes what is there. */
export function policyWriter(builder: Builder, environment: Item) {
    const key = keyOf(environment) as string
    const published = publishedEnvironment(builder, environment)

    return (path: readonly string[], value: unknown, kind: 'typing' | 'choice' = 'choice') => {
        let at: readonly string[] = ['policies', ...path]

        while (value === undefined && at.length > 1) {
            const parent = valueAt(environment, at.slice(0, -1))
            const alone = isObject(parent) && Object.keys(parent).every((each) => each === at.at(-1))
            if (!alone || isObject(valueAt(published, at.slice(0, -1)))) break
            at = at.slice(0, -1)
        }

        const step: Step[] = ['environments', { key }, ...at]

        return builder.edit(step, value, kind)
    }
}

/**
 * What to write to leave a value to what the environment gives by itself: nothing, or that very value where
 * what is published writes it, so that nothing counts as changed.
 */
export const unset = (published: Item | undefined, path: readonly string[], itself: unknown) =>
    published && policyAt(published, ...path) === itself ? itself : undefined

/** What the draft holds at a path inside the policies of an environment. */
export const policyAt = (environment: Item, ...path: string[]) =>
    path.reduce<unknown>(member, member(environment, 'policies'))

/** The issues of a part of the policies. */
export const policyIssues = (builder: Builder, environment: Item, ...path: string[]) =>
    issuesAt(builder.issues, ['environments', { key: keyOf(environment) as string }, 'policies', ...path])

/** Whether the policies, or the part of them named, can be shown field by field. */
export const readablePolicy = (value: unknown) => value === undefined || isObject(value)
