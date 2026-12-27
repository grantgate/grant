// SPDX-License-Identifier: Apache-2.0
// The problems of a draft, matched to what each one is about (04 §9, §10). A list item is named by the key
// it has in the draft, so a problem stays with its action when the list is reordered.

import { type ConfigIssue, parseConfig, validateReferences } from '@grantgate/config-model'
import { keyOf, type Path, type Step, valueAt } from './draft-document.ts'

export type Located = ConfigIssue & { at: Path }

/**
 * What the browser can tell at once: the shape of the document and what refers to what. Conditions and the
 * settings a connector takes are only known to the server's check.
 */
export function browserCheck(document: unknown): ConfigIssue[] {
    const { config, issues } = parseConfig(document)

    return config ? [...issues, ...validateReferences(config)] : issues
}

export function located(document: unknown, issues: readonly ConfigIssue[]): Located[] {
    return issues.map((issue) => {
        let current: unknown = document
        const at = issue.pointer.map((segment): Step => {
            const container = current as Record<string | number, unknown> | null | undefined
            current = container?.[segment]
            const key = typeof segment === 'number' ? keyOf(current) : undefined

            return key === undefined ? String(segment) : { key }
        })

        return { ...issue, at }
    })
}

/** The problems at `path` or inside it. */
export const issuesAt = (issues: readonly Located[], path: Path) =>
    issues.filter((issue) =>
        path.every((step, index) => {
            const here = issue.at[index]
            return typeof step === 'string'
                ? here === step
                : typeof here === 'object' && here.key === step.key
        })
    )

/** The step that names the item called `id` in the list at `path`. */
export function itemStep(document: unknown, path: Path, id: string): Step | undefined {
    const list = valueAt(document, path)
    const item = Array.isArray(list)
        ? list.find((each) => (each as { id?: unknown } | null)?.id === id)
        : undefined
    const key = keyOf(item)

    return key === undefined ? undefined : { key }
}
