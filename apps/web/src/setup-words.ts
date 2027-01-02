// SPDX-License-Identifier: Apache-2.0
// The words of a project's setup checklist: names for ids, the lines and counts of each step, which steps
// block completion, and the mark a step carries. The caller passes the translation function in, so this
// module knows no language state, React or DOM.

import type { TFunction, TOptions } from 'i18next'
import type { SetupChecklistAnswer, SetupItem, SetupRefused, WorkflowProblem } from './api.ts'
import { unshownTarget } from './channel-edits.ts'

export type Translate = TFunction<'settings'>

const STEP_KEYS = {
    source: 'checklist.step.source',
    environments: 'checklist.step.environments',
    release_types: 'checklist.step.release_types',
    first_action: 'checklist.step.first_action',
    workflow: 'checklist.step.workflow',
    channels: 'checklist.step.channels',
    access: 'checklist.step.access',
    publish: 'checklist.step.publish',
    first_release: 'checklist.step.first_release'
} as const satisfies Record<SetupItem['key'], string>

const WORKFLOW_REASON_KEYS = {
    not_configured: 'checklist.workflowReason.not_configured',
    not_found: 'checklist.workflowReason.not_found',
    not_startable: 'checklist.workflowReason.not_startable',
    missing_inputs: 'checklist.workflowReason.missing_inputs',
    unsent_inputs: 'checklist.workflowReason.unsent_inputs',
    not_checked: 'checklist.workflowReason.not_checked',
    templated: 'checklist.workflowReason.templated',
    no_connection: 'checklist.workflowReason.no_connection',
    not_allowed: 'checklist.workflowReason.not_allowed',
    unreadable: 'checklist.workflowReason.unreadable',
    rate_limited: 'checklist.workflowReason.rate_limited',
    not_answered: 'checklist.workflowReason.not_answered'
} as const satisfies Record<WorkflowProblem['reason'], string>

const WHAT_KEYS = {
    draft: 'checklist.whatDraft',
    published: 'checklist.whatPublished'
} as const

const READ_FROM_KEYS = {
    draft: 'checklist.readFromDraft',
    published: 'checklist.readFromPublished'
} as const

type ChecklistWord =
    | (typeof STEP_KEYS)[SetupItem['key']]
    | (typeof WORKFLOW_REASON_KEYS)[WorkflowProblem['reason']]
    | (typeof WHAT_KEYS)[keyof typeof WHAT_KEYS]
    | (typeof READ_FROM_KEYS)[keyof typeof READ_FROM_KEYS]
    | 'checklist.refusedCount'
    | 'checklist.sourceCount'
    | 'checklist.actionCount'
    | 'checklist.channelCount'
    | 'checklist.environmentLine'
    | 'checklist.releaseTypeLine'
    | 'checklist.workflowActionCount'
    | 'checklist.noConnection'
    | 'checklist.uses'
    | 'checklist.notAllowed'
    | 'checklist.workflowLine'
    | 'checklist.couldNotRead'
    | 'checklist.noSource'
    | 'checklist.noEnvironments'
    | 'checklist.noReleaseTypes'
    | 'checklist.withoutSource'
    | 'checklist.noActions'
    | 'checklist.noWorkflowAction'
    | 'checklist.noChannels'
    | 'checklist.everyAction'
    | 'checklist.nobodyRuns'
    | 'checklist.needsApproversCount'
    | 'checklist.anyEnvironment'
    | 'checklist.noPublish'
    | 'checklist.publishedUnchecked'
    | 'checklist.publishedRevision'
    | 'checklist.noRelease'
    | 'checklist.newestRelease'
    | 'checklist.joinAnd'
    | 'checklist.configurationUnreadable'
    | 'checklist.nothingWritten'
    | 'checklist.checksUsed'
    | 'checklist.complete'
    | 'checklist.completeUnchecked'
    | 'checklist.completeUnknown'
    | 'checklist.mark.notSetUp'
    | 'checklist.mark.done'
    | 'checklist.mark.notDone'
    | 'checklist.mark.notKnown'

const say = (t: Translate, key: ChecklistWord, values?: Record<string, unknown>) =>
    String(t(key, values as TOptions))

const counted = (t: Translate, key: ChecklistWord, count: number) => say(t, key, { count })

export const stepLabel = (key: SetupItem['key'], t: Translate) => say(t, STEP_KEYS[key])

const workflowReason = (reason: WorkflowProblem['reason'], t: Translate) =>
    say(t, WORKFLOW_REASON_KEYS[reason])

/** The names the draft or published document gives for ids the server's facts use. */
export interface SetupNames {
    actions: Record<string, string>
    environments: Record<string, string>
    releaseTypes: Record<string, string>
    sources: Record<string, string>
    channels: Record<string, string>
}

const listOf = (value: unknown) =>
    Array.isArray(value)
        ? value.filter(
              (each): each is Record<string, unknown> =>
                  each !== null && typeof each === 'object' && !Array.isArray(each)
          )
        : []

export function setupNamesOf(document: unknown): SetupNames {
    const root =
        document !== null && typeof document === 'object' && !Array.isArray(document)
            ? (document as Record<string, unknown>)
            : {}
    const tableOf = (key: string, field: string, named = (_: unknown) => true) =>
        Object.fromEntries(
            listOf(root[key]).flatMap((item) => {
                const id = item.id
                if (typeof id !== 'string') return []
                const name = item[field]

                return [[id, typeof name === 'string' && name !== '' && named(item) ? name : id]]
            })
        )

    return {
        actions: tableOf('actions', 'label'),
        environments: tableOf('environments', 'name'),
        releaseTypes: tableOf('releaseTypes', 'name'),
        sources: tableOf('sources', 'repo'),
        // By its target, unless that may be a credential.
        channels: tableOf('channels', 'target', (channel) => !unshownTarget(channel))
    }
}

export const nameOf = (table: Record<string, string>, id: string) =>
    (Object.hasOwn(table, id) ? table[id] : id) ?? id

export function refusedCount(item: SetupItem): number {
    if (!item.facts) return 0
    if (item.key === 'publish') return item.facts.errors ?? 0
    if (item.key === 'workflow' || item.key === 'access' || item.key === 'first_release') return 0

    const refused: SetupRefused[] | null | undefined = item.facts.refused

    return refused?.reduce((count, each) => count + each.codes.length, 0) ?? 0
}

const refusedLine = (count: number, t: Translate) => counted(t, 'checklist.refusedCount', count)

const connectionLines = (
    key: SetupItem['key'],
    held: Array<{ id: string; connection: string | null; status: string }>,
    names: SetupNames,
    t: Translate
) => {
    const label = (id: string) => {
        if (key === 'source') return nameOf(names.sources, id)
        if (key === 'first_action') return nameOf(names.actions, id)
        if (key === 'channels') return nameOf(names.channels, id)

        return id
    }

    return held.map((each) => {
        if (each.connection === null) return say(t, 'checklist.noConnection', { name: label(each.id) })
        const values = { name: label(each.id), connection: each.connection }

        return each.status === 'not_allowed'
            ? say(t, 'checklist.notAllowed', values)
            : say(t, 'checklist.uses', { ...values, status: each.status })
    })
}

const workflowLine = (problem: WorkflowProblem, names: SetupNames, t: Translate) => {
    const action = nameOf(names.actions, problem.action)
    const detail =
        problem.reason === 'missing_inputs' && problem.missing?.length
            ? ` (${problem.missing.join(', ')})`
            : problem.reason === 'unsent_inputs' && problem.unsent?.length
              ? ` (${problem.unsent.join(', ')})`
              : ''

    return say(t, 'checklist.workflowLine', {
        action,
        reason: workflowReason(problem.reason, t),
        detail
    })
}

/** Why a step is as the server says, in words. Empty facts mean its configuration could not be read. */
export function itemLines(item: SetupItem, names: SetupNames, t: Translate): string[] {
    if (item.facts === undefined) return [say(t, 'checklist.couldNotRead')]

    const refused = refusedCount(item)
    const refusedText = refused > 0 ? [refusedLine(refused, t)] : []

    switch (item.key) {
        case 'source': {
            const facts = item.facts
            if (facts.count === 0) return [say(t, 'checklist.noSource')]
            return [
                counted(t, 'checklist.sourceCount', facts.count),
                ...connectionLines('source', facts.unhealthy, names, t),
                ...refusedText
            ]
        }
        case 'environments': {
            const facts = item.facts
            if (facts.count === 0) return [say(t, 'checklist.noEnvironments')]
            return [
                say(t, 'checklist.environmentLine', {
                    count: facts.count,
                    names: facts.names.join(', ')
                }),
                ...refusedText
            ]
        }
        case 'release_types': {
            const facts = item.facts
            if (facts.count === 0) return [say(t, 'checklist.noReleaseTypes')]
            return [
                say(t, 'checklist.releaseTypeLine', {
                    count: facts.count,
                    names: facts.names.join(', ')
                }),
                ...(facts.withoutSource.length > 0
                    ? [
                          say(t, 'checklist.withoutSource', {
                              names: facts.withoutSource
                                  .map((id) => nameOf(names.releaseTypes, id))
                                  .join(', ')
                          })
                      ]
                    : []),
                ...refusedText
            ]
        }
        case 'first_action': {
            const facts = item.facts
            if (facts.count === 0) return [say(t, 'checklist.noActions')]
            return [
                counted(t, 'checklist.actionCount', facts.count),
                ...connectionLines('first_action', facts.unhealthy, names, t),
                ...refusedText
            ]
        }
        case 'workflow': {
            const facts = item.facts
            if (facts.count === 0) return [say(t, 'checklist.noWorkflowAction')]
            if (facts.problems.length === 0)
                return [say(t, 'checklist.workflowActionCount', { count: facts.count })]
            return facts.problems.map((problem) => workflowLine(problem, names, t))
        }
        case 'channels': {
            const facts = item.facts
            if (facts.count === 0) return [say(t, 'checklist.noChannels')]
            return [
                counted(t, 'checklist.channelCount', facts.count),
                ...connectionLines('channels', facts.unhealthy, names, t),
                ...refusedText
            ]
        }
        case 'access': {
            const facts = item.facts
            if (facts.count === 0) return [say(t, 'checklist.noActions')]
            if (facts.nobodyRuns.length === 0 && facts.tooFewApprovers.length === 0)
                return [say(t, 'checklist.everyAction')]
            return [
                ...(facts.nobodyRuns.length > 0
                    ? [
                          say(t, 'checklist.nobodyRuns', {
                              names: facts.nobodyRuns.map((id) => nameOf(names.actions, id)).join(', ')
                          })
                      ]
                    : []),
                ...facts.tooFewApprovers.map((each) =>
                    say(t, 'checklist.needsApproversCount', {
                        required: each.required,
                        action: nameOf(names.actions, each.action),
                        environment:
                            each.environment === null
                                ? say(t, 'checklist.anyEnvironment')
                                : nameOf(names.environments, each.environment),
                        eligible: each.eligible
                    })
                )
            ]
        }
        case 'publish': {
            const facts = item.facts
            if (facts.revision === null) return [say(t, 'checklist.noPublish')]
            if (facts.errors === null)
                return [say(t, 'checklist.publishedUnchecked', { revision: facts.revision })]
            return facts.errors > 0
                ? [refusedLine(facts.errors, t)]
                : [say(t, 'checklist.publishedRevision', { revision: facts.revision })]
        }
        case 'first_release': {
            const facts = item.facts
            return facts.tag === null
                ? [say(t, 'checklist.noRelease')]
                : [say(t, 'checklist.newestRelease', { tag: facts.tag })]
        }
    }
}

export function configurationLines(
    configuration: SetupChecklistAnswer['configuration'],
    t: Translate
): string[] {
    const lines: string[] = []

    if (configuration.unreadable.length > 0) {
        const what = configuration.unreadable
            .map((each) => say(t, WHAT_KEYS[each]))
            .join(say(t, 'checklist.joinAnd'))
        lines.push(say(t, 'checklist.configurationUnreadable', { what }))
    } else if (configuration.from === null) {
        lines.push(say(t, 'checklist.nothingWritten'))
    } else {
        lines.push(say(t, READ_FROM_KEYS[configuration.from]))
    }
    if (!configuration.checked) {
        lines.push(say(t, 'checklist.checksUsed'))
    }

    return lines
}

function started(item: SetupItem): boolean {
    if (!item.facts || !('count' in item.facts)) return false

    return typeof item.facts.count === 'number' && item.facts.count > 0
}

export const optionalNotBegun = (item: SetupItem) =>
    item.skippable && item.state === 'not_done' && !started(item)

export const blocksCompletion = (item: SetupItem) =>
    item.skippable ? !optionalNotBegun(item) && item.state === 'not_done' : item.state === 'not_done'

export const doneCount = (items: SetupItem[]): number => items.filter((item) => item.state === 'done').length

/** What an explicit workflow check was made on: the configuration and its steps, not when they were read. */
export const checklistFingerprint = (answer: SetupChecklistAnswer, version: string): string =>
    JSON.stringify({ version, configuration: answer.configuration, items: answer.items })

/** Whether the workflow is only unchecked, rather than held back by another reason from the server. */
export const workflowCheckable = (item: SetupItem | undefined): boolean => {
    if (item?.key !== 'workflow' || item.state !== 'not_known' || (item.facts?.count ?? 0) === 0) {
        return false
    }

    return (item.facts?.problems ?? []).every((problem) => problem.reason === 'not_checked')
}

export const completeLine = (unknown: SetupItem | undefined, t: Translate, names?: SetupNames): string => {
    if (unknown?.key === 'workflow') {
        const problems = unknown.facts?.problems ?? []
        if (problems.length === 0 || problems.every((problem) => problem.reason === 'not_checked')) {
            return say(t, 'checklist.completeUnchecked')
        }
        const table = names ?? setupNamesOf(undefined)

        return `${say(t, 'checklist.complete')} ${problems.map((problem) => workflowLine(problem, table, t)).join(' ')}`
    }
    if (unknown) {
        return say(t, 'checklist.completeUnknown', { step: stepLabel(unknown.key, t) })
    }

    return say(t, 'checklist.complete')
}

export const markOf = (item: SetupItem, t: Translate) => {
    if (optionalNotBegun(item)) {
        return {
            tone: 'quiet' as const,
            glyph: 'stop' as const,
            word: say(t, 'checklist.mark.notSetUp')
        }
    }
    if (item.state === 'done') {
        return { tone: 'pass' as const, glyph: 'pass' as const, word: say(t, 'checklist.mark.done') }
    }
    if (item.state === 'not_done') {
        return {
            tone: 'wait' as const,
            glyph: 'queue' as const,
            word: say(t, 'checklist.mark.notDone')
        }
    }

    return { tone: 'quiet' as const, glyph: 'wait' as const, word: say(t, 'checklist.mark.notKnown') }
}
