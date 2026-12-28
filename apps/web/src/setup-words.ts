// SPDX-License-Identifier: Apache-2.0
// The words of a project's setup checklist, pure: names for ids, the lines and counts of each step,
// which steps block completion, and the mark a step carries. No React and no DOM.

import type { SetupChecklistAnswer, SetupItem, SetupRefused, WorkflowProblem } from './api.ts'

export const STEP_LABELS: Record<SetupItem['key'], string> = {
    source: 'Connect a source',
    environments: 'Define environments',
    release_types: 'Describe your releases',
    first_action: 'Create your first action',
    workflow: 'Set up the workflow',
    channels: 'Choose where cards go',
    access: 'Who can press and approve',
    publish: 'Publish',
    first_release: 'Receive your first release'
}

const WORKFLOW_REASONS: Record<WorkflowProblem['reason'], string> = {
    not_configured: 'the workflow setup is incomplete',
    not_found: 'the workflow file was not found',
    not_startable: 'the workflow cannot be started',
    missing_inputs: 'the workflow does not take every input the action sends',
    unsent_inputs: 'the workflow needs inputs the action does not send',
    not_checked: 'workflow files have not been checked yet',
    templated: 'the repository or workflow is written as a placeholder',
    no_connection: 'the GitHub connection is missing or off',
    unreadable: 'the workflow file could not be read',
    rate_limited: 'workflow files could not all be checked now',
    not_answered: 'the workflow file did not answer in time'
}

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
    const tableOf = (key: string, field: string) =>
        Object.fromEntries(
            listOf(root[key]).flatMap((item) => {
                const id = item.id
                if (typeof id !== 'string') return []
                const name = item[field]

                return [[id, typeof name === 'string' && name !== '' ? name : id]]
            })
        )

    return {
        actions: tableOf('actions', 'label'),
        environments: tableOf('environments', 'name'),
        releaseTypes: tableOf('releaseTypes', 'name'),
        sources: tableOf('sources', 'repo'),
        channels: tableOf('channels', 'target')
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

const refusedLine = (count: number) => `Publishing would refuse ${count} thing${count === 1 ? '' : 's'} here.`

const connectionLines = (
    key: SetupItem['key'],
    held: Array<{ id: string; connection: string | null; status: string }>,
    names: SetupNames
) => {
    const label = (id: string) => {
        if (key === 'source') return nameOf(names.sources, id)
        if (key === 'first_action') return nameOf(names.actions, id)
        if (key === 'channels') return nameOf(names.channels, id)

        return id
    }

    return held.map((each) =>
        each.connection === null
            ? `${label(each.id)} has no connection.`
            : `${label(each.id)} uses ${each.connection}, which is ${each.status}.`
    )
}

const workflowLine = (problem: WorkflowProblem, names: SetupNames) => {
    const action = nameOf(names.actions, problem.action)
    const detail =
        problem.reason === 'missing_inputs' && problem.missing?.length
            ? ` (${problem.missing.join(', ')})`
            : problem.reason === 'unsent_inputs' && problem.unsent?.length
              ? ` (${problem.unsent.join(', ')})`
              : ''

    return `${action}: ${WORKFLOW_REASONS[problem.reason]}${detail}.`
}

/** Why a step is as the server says, in words. Empty facts mean its configuration could not be read. */
export function itemLines(item: SetupItem, names: SetupNames): string[] {
    if (item.facts === undefined) return ['The configuration could not be read, so this step is not settled.']

    const refused = refusedCount(item)
    const refusedText = refused > 0 ? [refusedLine(refused)] : []

    switch (item.key) {
        case 'source': {
            const facts = item.facts
            if (facts.count === 0) return ['No source yet.']
            return [
                `${facts.count} source${facts.count === 1 ? '' : 's'}.`,
                ...connectionLines('source', facts.unhealthy, names),
                ...refusedText
            ]
        }
        case 'environments': {
            const facts = item.facts
            if (facts.count === 0) return ['No environments yet.']
            return [
                `${facts.count} environment${facts.count === 1 ? '' : 's'}: ${facts.names.join(', ')}.`,
                ...refusedText
            ]
        }
        case 'release_types': {
            const facts = item.facts
            if (facts.count === 0) return ['No release types yet.']
            return [
                `${facts.count} release type${facts.count === 1 ? '' : 's'}: ${facts.names.join(', ')}.`,
                ...(facts.withoutSource.length > 0
                    ? [
                          `No release can reach: ${facts.withoutSource
                              .map((id) => nameOf(names.releaseTypes, id))
                              .join(', ')}.`
                      ]
                    : []),
                ...refusedText
            ]
        }
        case 'first_action': {
            const facts = item.facts
            if (facts.count === 0) return ['No actions yet.']
            return [
                `${facts.count} action${facts.count === 1 ? '' : 's'}.`,
                ...connectionLines('first_action', facts.unhealthy, names),
                ...refusedText
            ]
        }
        case 'workflow': {
            const facts = item.facts
            if (facts.count === 0) return ['No action starts a GitHub workflow.']
            if (facts.problems.length === 0)
                return [
                    `${facts.count} GitHub workflow action${facts.count === 1 ? '' : 's'} ${facts.count === 1 ? 'takes' : 'take'} what they send.`
                ]
            return facts.problems.map((problem) => workflowLine(problem, names))
        }
        case 'channels': {
            const facts = item.facts
            if (facts.count === 0) return ['No channels yet.']
            return [
                `${facts.count} channel${facts.count === 1 ? '' : 's'}.`,
                ...connectionLines('channels', facts.unhealthy, names),
                ...refusedText
            ]
        }
        case 'access': {
            const facts = item.facts
            if (facts.count === 0) return ['No actions yet.']
            if (facts.nobodyRuns.length === 0 && facts.tooFewApprovers.length === 0)
                return ['Every action has someone who can run it.']
            return [
                ...(facts.nobodyRuns.length > 0
                    ? [
                          `No one can run: ${facts.nobodyRuns
                              .map((id) => nameOf(names.actions, id))
                              .join(', ')}.`
                      ]
                    : []),
                ...facts.tooFewApprovers.map(
                    (each) =>
                        `Needs ${each.required} eligible approver${each.required === 1 ? '' : 's'} for ${nameOf(names.actions, each.action)} in ${each.environment === null ? 'any environment' : nameOf(names.environments, each.environment)} (${each.eligible} eligible).`
                )
            ]
        }
        case 'publish': {
            const facts = item.facts
            if (facts.revision === null) return ['Nothing is published yet.']
            if (facts.errors === null)
                return [`Published revision ${facts.revision}. Publishing was not checked.`]
            return facts.errors > 0 ? [refusedLine(facts.errors)] : [`Published revision ${facts.revision}.`]
        }
        case 'first_release': {
            const facts = item.facts
            return facts.tag === null ? ['No release yet.'] : [`Newest release: ${facts.tag}.`]
        }
    }
}

export function configurationLines(configuration: SetupChecklistAnswer['configuration']): string[] {
    const lines: string[] = []

    if (configuration.unreadable.length > 0) {
        lines.push(`Could not read the ${configuration.unreadable.join(' and ')} configuration.`)
    } else if (configuration.from === null) {
        lines.push('Nothing is written yet.')
    } else {
        lines.push(`Read from the ${configuration.from} configuration.`)
    }
    if (!configuration.checked) {
        lines.push(
            'Your checks are used up for this minute, so what publishing would refuse is not known. Load the page again in a minute.'
        )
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

export const completeLine = (unknown: SetupItem | undefined, names?: SetupNames): string => {
    if (unknown?.key === 'workflow') {
        const problems = unknown.facts?.problems ?? []
        if (problems.length === 0 || problems.every((problem) => problem.reason === 'not_checked')) {
            return 'Setup complete. The workflow files were not checked.'
        }
        const table = names ?? setupNamesOf(undefined)

        return `Setup complete. ${problems.map((problem) => workflowLine(problem, table)).join(' ')}`
    }
    if (unknown) return `Setup complete. ${STEP_LABELS[unknown.key]} is not known.`

    return 'Setup complete.'
}

export const markOf = (item: SetupItem) => {
    if (optionalNotBegun(item)) {
        return { tone: 'quiet' as const, glyph: 'stop' as const, word: 'Not set up' }
    }
    if (item.state === 'done') {
        return { tone: 'pass' as const, glyph: 'pass' as const, word: 'Done' }
    }
    if (item.state === 'not_done') {
        return { tone: 'wait' as const, glyph: 'queue' as const, word: 'Not done' }
    }

    return { tone: 'quiet' as const, glyph: 'wait' as const, word: 'Not known' }
}
