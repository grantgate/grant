// SPDX-License-Identifier: Apache-2.0
// The request a run is sent with (.plan/11 §7), made from what the dispatch preflight judged: the settings
// selected at admission with their `{{ }}` templates rendered (07 §11). Secrets stay references by name: the
// executor reads them last. A checklist sends nothing: only its words are rendered, for people to read. Pure;
// reading and sending are the caller's.

import type { OrgRole } from '@grantgate/auth'
import {
    EXECUTOR_CAPABILITIES,
    type ProjectRole,
    parseDuration,
    type ResultMode
} from '@grantgate/config-model'
import { type Checklist, MAX_INSTRUCTIONS_LENGTH, MAX_ITEM_TEXT_LENGTH } from '@grantgate/connector-manual'
import type { DispatchRequest, JsonValue, RenderedMapping } from '@grantgate/connector-sdk'
import {
    type CalendarState,
    DEFAULT_RUN_TIMEOUT_MS,
    type DeploymentRun,
    executorFieldPolicy,
    grantPage,
    inputsActivation,
    isStorableText,
    type ReleaseRecord,
    runRuleContext,
    writtenRelease
} from '@grantgate/core'
import type { NewRun, ProjectRow } from '@grantgate/db'
import { type RenderOptions, render } from '@grantgate/expression'
import { type ParamsOf, said, type Words } from '@grantgate/words'
import type { RunDispatchSnapshot } from './run-dispatch-snapshot.ts'

/** A person as templates name one. The email is a verified one, or null. */
export interface DispatchPerson {
    name: string | null
    email: string | null
}

export interface DispatchActor extends DispatchPerson {
    id: string
    orgRole: OrgRole | null
    roles: ProjectRole[]
}

export interface DispatchFacts {
    run: { id: string; number: number }
    /** Of the admission only what templates read must be there, so that a preview can make one up. */
    snapshot: Omit<RunDispatchSnapshot, 'admission' | 'document'> & {
        document?: unknown
        admission: Partial<RunDispatchSnapshot['admission']> &
            Pick<RunDispatchSnapshot['admission'], 'inputs' | 'reason'>
    }
    project: ProjectRow
    release: ReleaseRecord
    /** The release's runs that counted when the preflight judged, without this run. */
    deploymentRuns: readonly DeploymentRun[]
    /** What the preflight judged the environment's calendar to be, and when. */
    calendar: CalendarState
    now: Date
    source: NewRun['source']
    actor: DispatchActor
    approvers: DispatchPerson[]
    /** 1 the first time the run is offered to its executor. */
    attempt: number
    /** GRANT_BASE_URL. */
    baseUrl: string
}

export type BuiltDispatch =
    | {
          ok: true
          /** `token` is the run token of this claim. It goes into grant_context and nowhere else. */
          request(token: string): DispatchRequest
          timeoutMs: number
          fireAndForget: boolean
      }
    /**
     * A template cannot be rendered. It says which and what to do, and quotes no value: `message` to whoever
     * reads of a run that was refused, `problem` alone to one who is only trying the action.
     */
    | { ok: false; message: string; problem: string; words?: Words }

/** Why a template failed, in words that hold nothing of the values it read (07 §11.7). */
const FAILURES: Record<string, string> = {
    'TPL-111':
        'reads a value this run does not have: give it a `default` filter, or correct the name it reads',
    'TPL-120': 'refers to a secret where none may be used',
    'TPL-130': 'would put a line break or a control character into a header',
    'TPL-131': 'does not make a usable URL path',
    'TPL-132': 'renders to more than is allowed',
    'TPL-133': 'gives a kind of value that cannot be used there',
    blank: 'renders to nothing',
    unstorable: 'renders to text that cannot be stored'
}

const MAX_NAME = 60

/** A failure as the registry names it, which takes no hyphen. */
const named = (code: string) =>
    (code in FAILURES ? code.replace('-', '') : 'unknown') as ParamsOf<'failure.template'>['why']

class TemplateFailure extends Error {
    /** What the message calls the place: the field's path, unless that would repeat what must not be. */
    where: string
    readonly code: string

    constructor(field: string, code: string) {
        super(code)
        this.where = `\`${field}\``
        this.code = code
    }
}

const isMap = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

const within = (field: string, key: string | number) =>
    typeof key === 'number' ? `${field}[${key}]` : `${field}.${Array.from(key).slice(0, MAX_NAME).join('')}`

type Activation = Record<string, unknown>

/** The first string under `node` that fails alone, or `node` itself: together they may be too large. */
function failing(node: unknown, field: string, activation: Activation, options: RenderOptions): string {
    const entries: [string | number, unknown][] = Array.isArray(node)
        ? [...node.entries()]
        : isMap(node)
          ? Object.entries(node)
          : []

    for (const [key, child] of entries) {
        if (render(child as never, activation, options).error) {
            return failing(child, within(field, key), activation, options)
        }
    }

    return field
}

function rendered(node: unknown, field: string, activation: Activation, options: RenderOptions) {
    const { value, error } = render(node as never, activation, options)

    if (error) throw new TemplateFailure(failing(node, field, activation, options), error.code)

    return value
}

/** The executor's settings, each rendered for where it stands (07 §11.6). */
function configOf({ action }: DispatchFacts['snapshot'], activation: Activation) {
    const { kind, config } = action.executor
    const setting = (value: unknown, path: string[]) => {
        const { target, secrets } = executorFieldPolicy(kind, path)

        return rendered(value, path.reduce(within, 'executor.config'), activation, {
            context: 'executor.config',
            target,
            field: { secrets }
        })
    }
    /** A failure names a header by its place: a written name may be a value pasted where the name belongs. */
    const header = (value: unknown, name: string, place: number) => {
        try {
            return setting(value, ['headers', name])
        } catch (error) {
            if (error instanceof TemplateFailure) {
                error.where = `header ${place} of \`executor.config.headers\` (a name of ${name.length} characters)`
            }

            throw error
        }
    }

    return Object.fromEntries(
        Object.entries((config ?? {}) as Record<string, unknown>).map(([key, value]) => [
            key,
            // Each header and each credential stands for itself: one may hold a secret, the next may not.
            (key === 'headers' || key === 'auth') && isMap(value)
                ? Object.fromEntries(
                      Object.entries(value).map(([name, each], at) => [
                          name,
                          key === 'headers' ? header(each, name, at + 1) : setting(each, [key, name])
                      ])
                  )
                : setting(value, [key])
        ])
    )
}

/**
 * The project's GitHub sources that a workflow takes a repository (`repo`) and a branch (`ref`) from, where
 * it names none of its own (03 §8.4).
 */
export function sourcesTaken(
    written: Record<string, unknown>,
    sources: DispatchFacts['snapshot']['config']['sources']
) {
    const github = sources.filter((source) => source.kind === 'github')
    const named = String(written.repo ?? github[0]?.repo).toLowerCase()

    return {
        repo: written.repo === undefined ? github[0] : undefined,
        // Only the branch of the repository being dispatched to: another's would be a guess.
        ref: written.ref === undefined ? github.find((each) => each.repo.toLowerCase() === named) : undefined
    }
}

/** The settings of a workflow, with what the project's sources give for what it leaves out. */
function withSourceDefaults(config: Record<string, unknown>, { config: project }: DispatchFacts['snapshot']) {
    const taken = sourcesTaken(config, project.sources)
    const repo = config.repo ?? taken.repo?.repo
    const ref = config.ref ?? taken.ref?.defaultBranch

    return { ...config, ...(repo !== undefined && { repo }), ...(ref !== undefined && { ref }) }
}

function mappingOf({ action }: DispatchFacts['snapshot'], activation: Activation): RenderedMapping {
    const target = EXECUTOR_CAPABILITIES[action.executor.kind].mapping

    if (target === null || Object.keys(action.mapping).length === 0) return { kind: 'none' }

    const value = rendered(action.mapping, 'mapping', activation, {
        context: 'mapping',
        target: target === 'body' ? 'body-json' : target
    })

    // A body keeps what each value is, a whole number as a bigint and a time as a Date (07 §11.5).
    return target === 'body'
        ? { kind: 'json', value: value as JsonValue }
        : { kind: 'inputs', values: value as Record<string, string> }
}

const baseOf = ({ baseUrl }: DispatchFacts) => baseUrl.replace(/\/+$/, '')

/** The run's page, as CI and what a template writes are given it: the same address as its cards link to. */
const runUrlOf = ({ baseUrl, project, run }: DispatchFacts) =>
    grantPage(
        { baseUrl, orgId: project.orgId },
        `/projects/${encodeURIComponent(project.slug)}/runs/${run.number}`
    )

/** What to say of a template that stopped the run; any other error is not this one's to explain. */
function templateFailed(error: unknown, actionId: string, not: 'sent' | 'started') {
    if (!(error instanceof TemplateFailure)) throw error

    const why = FAILURES[error.code] ?? 'cannot be rendered'
    const problem = `The template in ${error.where} of the action \`${actionId}\` ${why}`
    const params = { where: error.where, action: actionId, why: named(error.code), not }

    return {
        ok: false as const,
        problem,
        ...said('failure.template', {
            params,
            message: `${problem}, so this run was not ${not}. Correct the action, publish, then start a new run.`
        })
    }
}

/** What templates read (07 §4): the same release, project and environment names rules read. */
function activationOf(facts: DispatchFacts): Activation {
    const { run, snapshot, project, release, calendar, now, actor, source, deploymentRuns } = facts
    const { admission, config, action, environment } = snapshot
    const url = runUrlOf(facts)
    const {
        unavailableReleaseFacts: _,
        release: read,
        ...context
    } = runRuleContext({
        release,
        config,
        project,
        environment,
        calendar,
        now,
        deploymentRuns
    })
    const person = ({ name, email }: DispatchPerson) => ({ email, name })

    return {
        ...context,
        release: writtenRelease(read),
        action: {
            id: action.id,
            label: action.label,
            style: action.style,
            executorKind: action.executor.kind
        },
        inputs: inputsActivation(action.inputs, admission.inputs),
        actor: { ...actor, groups: [], source },
        run: {
            id: run.id,
            number: run.number,
            url,
            status: 'queued',
            attempt: facts.attempt,
            reason: admission.reason,
            requestedBy: person(actor),
            approvedBy: facts.approvers.map(person),
            // Not known yet. Publishing refuses a template that reads one.
            startedAt: null,
            finishedAt: null,
            durationSeconds: null,
            externalUrl: null
        }
    }
}

/** The words of a checklist, as everyone who works through one run is to read them. */
export interface ChecklistText {
    instructions: string
    /** By item id. */
    items: Record<string, string>
}

export type RenderedChecklist =
    | { ok: true; text: ChecklistText }
    | { ok: false; message: string; problem: string; words?: Words }

/**
 * The templates of a checklist's `instructions` and item texts, rendered as a request's settings are: its ids
 * and other settings are read as written. A text that comes out empty, too long or unstorable is refused too.
 */
export function renderChecklist(facts: DispatchFacts, { instructions, items }: Checklist): RenderedChecklist {
    const { action } = facts.snapshot
    const activation = activationOf(facts)
    const words = (source: string, path: (string | number)[], limit: number) => {
        const field = path.reduce(within, 'executor.config')
        const { target, secrets } = executorFieldPolicy(action.executor.kind, path)
        const text = rendered(source, field, activation, {
            context: 'executor.config',
            target,
            field: { secrets }
        }) as string

        // Instructions may be left out, so only an item has to say something.
        if (path.length > 1 && !text.trim()) throw new TemplateFailure(field, 'blank')
        if (text.length > limit) throw new TemplateFailure(field, 'TPL-132')
        if (!isStorableText(text)) throw new TemplateFailure(field, 'unstorable')

        return text
    }

    try {
        return {
            ok: true,
            text: {
                instructions: words(instructions, ['instructions'], MAX_INSTRUCTIONS_LENGTH),
                items: Object.fromEntries(
                    items.map(({ id, text }, index) => [
                        id,
                        words(text, ['items', index, 'text'], MAX_ITEM_TEXT_LENGTH)
                    ])
                )
            }
        }
    } catch (error) {
        return templateFailed(error, action.id, 'started')
    }
}

export function buildDispatchRequest(facts: DispatchFacts): BuiltDispatch {
    const { run, snapshot, release, actor, source } = facts
    const { action, environment } = snapshot
    const base = baseOf(facts)
    const url = runUrlOf(facts)
    const activation = activationOf(facts)
    const { kind } = action.executor
    let config: Record<string, unknown>
    let mapping: RenderedMapping

    try {
        config = configOf(snapshot, activation)
        mapping = mappingOf(snapshot, activation)
    } catch (error) {
        return templateFailed(error, action.id, 'sent')
    }

    if (kind === 'github.workflow_dispatch') config = withSourceDefaults(config, snapshot)

    const resultMode: ResultMode = action.result.mode ?? (EXECUTOR_CAPABILITIES[kind].modes[0] as ResultMode)

    return {
        ok: true,
        timeoutMs: parseDuration(action.result.timeout) ?? DEFAULT_RUN_TIMEOUT_MS,
        fireAndForget: resultMode === 'fire_and_forget',
        request: (token) => ({
            run: {
                id: run.id,
                number: run.number,
                url,
                actor: { id: actor.id, label: actor.name || actor.email || actor.id },
                ...(environment && { environmentId: environment.id }),
                source
            },
            release: {
                tag: release.tag,
                ...(release.version.raw && { version: release.version.raw }),
                ...(release.commitSha && { commitSha: release.commitSha })
            },
            action: { id: action.id, label: action.label },
            config,
            mapping,
            ...(config.includeGrantContext !== false && {
                grantContext: {
                    v: 1,
                    runId: run.id,
                    runUrl: url,
                    callbackUrl: `${base}/api/v1/runs/${run.id}`,
                    token
                }
            }),
            resultMode,
            idempotencyKey: run.id
        })
    }
}
