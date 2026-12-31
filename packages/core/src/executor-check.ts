// SPDX-License-Identifier: Apache-2.0
// What an action's connector says of its executor settings, as config issues (.plan/03 §15.5, 11 D-11.12).
// Core imports no connector: their checks are handed in by executor kind. Only draft validation, publish,
// export and import run them: a published configuration is read without them, so a problem found later
// stops nothing.

import {
    type ConfigIssue,
    configIssue,
    EXECUTOR_CAPABILITIES,
    type ExecutorKind,
    PLACEHOLDER,
    type ProjectConfig,
    type Segment
} from '@grantgate/config-model'
import { said } from '@grantgate/words'
import type { ExecutorChecks, ExecutorFinding } from './ports.ts'

/** The kinds whose `repo` and `ref` a source gives when an action leaves them out (03 §8.4). */
const SOURCE_OF: Partial<Record<ExecutorKind, 'github' | 'gitea'>> = {
    'github.workflow_dispatch': 'github',
    'gitea.workflow_dispatch': 'gitea'
}

/** Braces a template would have. A source's value is never rendered: it is used as it is written. */
const TEMPLATE = /\{\{[\s\S]*\}\}/

/** Whether a value is still to be bound at import, read as binding reads it. */
export const isUnbound = (value: unknown) => typeof value === 'string' && PLACEHOLDER.test(value.trim())

/** Whether a setting is a value still to be bound, or has one somewhere inside it. */
const holdsUnbound = (value: unknown): boolean =>
    isUnbound(value) ||
    (typeof value === 'object' && value !== null && Object.values(value).some(holdsUnbound))

/**
 * The settings an action runs with: what it writes, and what a source gives for what it leaves out. `from`
 * says where in the document a given value stands, and `templated` where a source names a branch with a
 * template: no run can use that, so it is no setting.
 */
export function sourcedSettings(
    config: Pick<ProjectConfig, 'sources'>,
    kind: ExecutorKind,
    written: Record<string, unknown>
) {
    const sources = config.sources.flatMap((source, index) =>
        source.kind === SOURCE_OF[kind] ? [{ ...source, index }] : []
    )
    const settings = { ...written }
    const from: Partial<Record<string, Segment[]>> = {}
    let templated: Segment[] | undefined

    if (settings.repo === undefined && sources[0]) {
        settings.repo = sources[0].repo
        from['config.repo'] = ['sources', sources[0].index, 'repo']
    }

    if (settings.ref === undefined) {
        const repo = typeof settings.repo === 'string' ? settings.repo.toLowerCase() : undefined
        const own = sources.find((source) => source.repo.toLowerCase() === repo)

        // Without a branch from a source, the run reads the repository's default branch (03 §4).
        if (own?.defaultBranch !== undefined) {
            const at = ['sources', own.index, 'defaultBranch']

            if (TEMPLATE.test(own.defaultBranch)) {
                templated = at
            } else {
                settings.ref = own.defaultBranch
                from['config.ref'] = at
            }
        }
    }

    return { settings, from, templated }
}

const placeOf = (pointer: readonly Segment[]) => JSON.stringify(pointer.map(String))

/** The steps of a connector's path as a pointer into `root`: a step into a list is a place in it. */
function pointerOf(steps: readonly string[], root: unknown): Segment[] {
    let node = root

    return steps.map((step) => {
        const segment = Array.isArray(node) ? Number(step) : step
        node = (node as Record<string, unknown> | undefined)?.[step]

        return segment
    })
}

/**
 * Whether the document's own checks already say what is wrong with a field: at the field itself, or, for a
 * setting that holds others, about a template inside it (`links`, and a secret in `links[0].label`). Built
 * once: a document can hold thousands of errors, and as many mapping keys to ask about.
 *
 * A bad template in one header therefore hides what a connector finds about any of `headers`, whose findings
 * name no header, until it is put right. Accepted: publishing is stopped either way.
 */
function coveredBy(errors: readonly ConfigIssue[]) {
    const fields = new Set<string>()
    const holders = new Set<string>()

    for (const { pointer, code } of errors) {
        fields.add(placeOf(pointer))

        // `actions[n].executor.config.<name>`: only a setting is taken to speak for what is inside it.
        for (let length = 5; code.startsWith('TPL-') && length < pointer.length; length++) {
            holders.add(placeOf(pointer.slice(0, length)))
        }
    }

    return (field: readonly Segment[]) => fields.has(placeOf(field)) || holders.has(placeOf(field))
}

/** What the connectors find wrong, leaving out what `found` already says. */
export function executorIssues(
    config: ProjectConfig,
    checks: ExecutorChecks,
    found: readonly ConfigIssue[],
    requireBound = true
): ConfigIssue[] {
    const covered = coveredBy(found.filter((issue) => issue.severity === 'error'))
    const issues = config.actions.flatMap((action, index) => {
        const { kind } = action.executor
        const { settings, from, templated } = sourcedSettings(config, kind, action.executor.config)
        // Core's own word, whether or not the kind has a check.
        const sourced =
            templated && !covered(templated)
                ? [
                      configIssue(
                          config,
                          'CFG-502',
                          templated,
                          said('CFG-502.templated_branch', {
                              message:
                                  'Invalid executor config: a source’s default branch is used as it is written, so it cannot be a template. Write the branch name.'
                          })
                      )
                  ]
                : []
        const check = checks.get(kind)

        if (!check) {
            return sourced
        }

        const at = (...rest: Segment[]): Segment[] => ['actions', index, ...rest]
        const mode = covered(at('result', 'mode'))
            ? undefined
            : (action.result.mode ?? EXECUTOR_CAPABILITIES[kind].modes[0])
        let findings: readonly ExecutorFinding[]

        try {
            findings = check({
                config: settings,
                mappingKeys: Object.keys(action.mapping).filter((key) => !covered(at('mapping', key))),
                ...(mode && { resultMode: mode })
            })
        } catch {
            // What was thrown may quote the settings: it is not repeated.
            return [
                ...sourced,
                configIssue(
                    config,
                    'CFG-502',
                    at('executor', 'config'),
                    said('CFG-502.unchecked', {
                        params: { kind },
                        message: `Invalid executor config: the settings of this \`${kind}\` action could not be checked, so it cannot be published. Undo the last change to them; if that does not help, report it as a fault in Grant.`
                    })
                )
            ]
        }

        const found = findings.flatMap((finding) => {
            const { code, severity, path } = finding
            const steps = path?.split('.') ?? []
            // Said where it was written: at the source, for what the action left out.
            const field =
                (path !== undefined && from[path]) ||
                at(...(steps[0] === 'mapping' ? [] : ['executor']), ...pointerOf(steps, { config: settings }))
            const value = steps.reduce<unknown>(
                (node, key) => (node as Record<string, unknown> | undefined)?.[key],
                { config: settings }
            )

            // A value still to be bound is not judged: publish asks for it (CFG-604). On an import it may be
            // anywhere inside the setting; the config as a whole is no setting, and is still spoken of.
            const unbound = isUnbound(value) || (!requireBound && steps.length > 1 && holdsUnbound(value))

            return unbound || covered(field)
                ? []
                : [configIssue(config, code, field, finding, undefined, severity)]
        })

        return [...sourced, ...found]
    })

    // Actions that take a value from the same source find the same thing wrong with it.
    return [
        ...new Map(issues.map((issue) => [`${issue.code} ${issue.path} ${issue.message}`, issue])).values()
    ]
}
