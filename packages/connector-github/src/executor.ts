// SPDX-License-Identifier: Apache-2.0
// The `github.workflow_dispatch` executor (.plan/11 §17.4). Dispatch is not idempotent on GitHub, so every
// error says whether the request reached GitHub (D-11.13), and correlation relies only on the
// `grant:<runId>` marker in the run's display title (D-11.5).

import {
    type ConnectorContext,
    ConnectorError,
    classNameOf,
    type DispatchPreview,
    type DispatchRequest,
    type DispatchResult,
    type Executor,
    type ExecutorValidationInput,
    type ExternalRef,
    type Joined,
    joined,
    type Logger,
    MASK,
    MAX_PROVIDER_MESSAGE,
    RUN_TOKEN_LENGTH,
    type StatusReport,
    said,
    textAround,
    type ValidationIssue,
    type Words
} from '@grantgate/connector-sdk'
import {
    GitHubClient,
    githubError,
    INCOMPLETE,
    jsonOf,
    type Operation,
    type Permissions,
    PUBLIC_API,
    splitRepo,
    unusableAnswer
} from './client.ts'
import { GRANT_CONTEXT_INPUT, inputNameProblems, MAX_INPUT_BYTES, MAX_INPUTS } from './limits.ts'
import { snippet } from './snippet.ts'
import { mapWorkflowRun, type WorkflowRunJson } from './status.ts'

/**
 * A server that predates run details refuses the key itself. An input the user happened to name
 * `return_run_details` also shows up in a 422 ("Unexpected inputs provided"), which is not that.
 */
const refusesRunDetailsKey = async (response: Response) => {
    try {
        const body = (await response.clone().json()) as { message?: unknown } | null
        if (typeof body?.message !== 'string') return false
        return /^(?:Invalid request\.\s+)?"return_run_details" is not a permitted key\.?$/i.test(
            body.message.trim()
        )
    } catch {
        return false
    }
}

/** Up to 500 runs of the same workflow in the correlation window. */
const CORRELATION_PAGES = 5
const CORRELATION_PAGE_SIZE = 100
/**
 * How long after a dispatch its run is looked for among the runs GitHub created. GitHub creates the run as it
 * takes the dispatch, not when a runner is free, so this is generous: it covers a slow request, a slow day at
 * GitHub and clocks that disagree. What was created later is another's: a run started by hand, which carries
 * no marker, must not leave every later search unable to answer.
 */
const CORRELATION_SPAN_MS = 10 * 60_000
/** The marker of any run Grant started, as run-name writes it from grant_context. */
const ANY_MARKER = /(^|[^0-9a-z-])grant:[0-9a-z]/i

const WRITE: Permissions = { actions: 'write' }
const READ: Permissions = { actions: 'read' }
/** What reading a repository takes, which every App with a repository permission has. */
const DESCRIBE: Permissions = { metadata: 'read' }

export interface WorkflowDispatchConfig {
    repo: string
    workflow: string
    /** Absent: the run is started on the repository's default branch (03 §4). */
    ref?: string
    includeGrantContext: boolean
}

/** What is wrong with a setting, with what names it. */
interface Why {
    message: string
    words?: Words | Joined
}

/** A sentence and its advice as Grant writes them, with what names both. */
interface Told {
    message: string
    hint?: string
    words?: Words | Joined
}

/** A search that cannot answer. Searching again would not change that. Its hint says to look first. */
const inconclusive = ({ message, hint, words }: Told) =>
    new ConnectorError('unknown', message, {
        retryable: false,
        sentToProvider: 'yes',
        hintLooksFirst: true,
        ...(hint && { hint }),
        ...(words && { words })
    })

const notSent = ({ message, hint, words }: Parameters<typeof inconclusive>[0]) =>
    new ConnectorError('invalid_request', message, {
        retryable: false,
        sentToProvider: 'no',
        ...(hint && { hint }),
        ...(words && { words })
    })

/**
 * A setting's text around its templates, in one piece when it has none; undefined when one reads a secret,
 * which no GitHub setting may hold. A rendered value has no template left: a `{{` in it is only text.
 */
type TextOf = (value: string) => string[] | undefined

const rendered: TextOf = (value) => [value]
const written: TextOf = textAround

/** Whether there is no text and no template to give any. */
const isBlank = (text: string[]) => text.length === 1 && text[0]?.trim() === ''

/**
 * Whether `owner/name` can still come of it. A template may give either side, or both and the `/`, so of a
 * templated repo only the characters written and the number of `/` are judged.
 */
const mayBeRepo = (text: string[]) =>
    text.length === 1
        ? splitRepo(text[0] as string) !== undefined
        : text.every((piece) => /^[A-Za-z0-9._/-]*$/.test(piece)) && text.join('').split('/').length <= 2

/**
 * Reads the config as the action stores it, or as rendered for a run; problems become validation issues.
 * What a template will put in is not known before the run, so only the text around it is judged.
 */
function readConfig(
    config: unknown,
    textOf: TextOf
): { config: Partial<WorkflowDispatchConfig>; issues: ValidationIssue[] } {
    const raw = (config ?? {}) as Record<string, unknown>
    const issues: ValidationIssue[] = []
    const error = (code: string, why: Why, path: string) =>
        issues.push({ code: `executor.github.${code}`, severity: 'error', ...why, path })
    const text = (value: unknown) => (typeof value === 'string' ? textOf(value) : undefined)
    const [repo, workflow, ref] = [text(raw.repo), text(raw.workflow), text(raw.ref)]
    // Only a secret keeps a string from being read, and then what to do is to take it out.
    const noted = (key: 'repo' | 'workflow' | 'ref', usual: Why): Why => {
        if (typeof raw[key] !== 'string' || text(raw[key]) !== undefined) return usual

        const secret = said('executor.setting.secret', {
            params: { setting: key },
            message: `A secret cannot be used in ${key}.`
        })
        const { message, words } = joined([secret, usual], [])

        return { message, ...(words && { words }) }
    }

    if (!repo || !mayBeRepo(repo)) {
        const usual = said('executor.github.invalid_repo', {
            message: 'Choose the repository as owner/name.'
        })

        error('invalid_repo', noted('repo', usual), 'config.repo')
    }

    if (!workflow || isBlank(workflow) || workflow.some((part) => part.includes('/'))) {
        const usual = said('executor.github.workflow_required', {
            message: 'Choose the workflow file, such as deploy.yml.'
        })

        error('workflow_required', noted('workflow', usual), 'config.workflow')
    }

    if (raw.ref !== undefined && (!ref || isBlank(ref))) {
        const usual = said('executor.github.ref_required', {
            message: 'Set the branch the workflow runs on, or leave ref out to use the default branch.'
        })

        error('ref_required', noted('ref', usual), 'config.ref')
    }

    if (raw.includeGrantContext !== undefined && typeof raw.includeGrantContext !== 'boolean') {
        const why = said('executor.github.invalid_include_grant_context', {
            message: 'includeGrantContext must be true or false.'
        })

        error('invalid_include_grant_context', why, 'config.includeGrantContext')
    }

    return {
        config: {
            ...(typeof raw.repo === 'string' && { repo: raw.repo }),
            ...(typeof raw.workflow === 'string' && { workflow: raw.workflow }),
            ...(typeof raw.ref === 'string' && { ref: raw.ref }),
            includeGrantContext: raw.includeGrantContext !== false
        },
        issues
    }
}

export function validateWorkflowDispatch(input: ExecutorValidationInput): ValidationIssue[] {
    const { config, issues } = readConfig(input.config, written)
    const keys = input.mappingKeys
    const count = keys.length + (config.includeGrantContext ? 1 : 0)

    for (const problem of inputNameProblems(keys)) {
        issues.push({ ...problem, severity: 'error', path: 'mapping' })
    }

    if (count > MAX_INPUTS) {
        const including = config.includeGrantContext ? ` including ${GRANT_CONTEXT_INPUT}` : ''

        issues.push({
            code: 'executor.github.too_many_inputs',
            severity: 'error',
            ...said('executor.github.too_many_inputs', {
                params: { max: MAX_INPUTS, n: count, context: including ? 'yes' : 'no' },
                message: `GitHub accepts at most ${MAX_INPUTS} inputs; this action sends ${count}${including}. Combine some into one JSON input.`
            }),
            path: 'mapping'
        })
    }

    if (input.sampleValues && inputBytes(input.sampleValues) > MAX_INPUT_BYTES) {
        const kb = MAX_INPUT_BYTES / 1024

        issues.push({
            code: 'executor.github.inputs_too_large',
            severity: 'error',
            ...said('executor.github.inputs_too_large', {
                params: { kb },
                message: `The inputs add up to more than ${kb} KB. Send less, or let the workflow fetch it.`
            }),
            path: 'mapping'
        })
    }

    if (input.resultMode === 'callback' && !config.includeGrantContext) {
        issues.push({
            code: 'executor.github.callback_needs_context',
            severity: 'error',
            ...said('executor.github.callback_needs_context', {
                message: 'The callback result mode needs grant_context. Turn includeGrantContext on.'
            }),
            path: 'config.includeGrantContext'
        })
    }

    if (
        !config.includeGrantContext &&
        (input.resultMode === 'provider_status' || input.resultMode === 'manual')
    ) {
        issues.push({
            code: 'executor.github.correlation_needs_context',
            severity: 'warning',
            ...said('executor.github.correlation_needs_context', {
                message:
                    'Without grant_context, Grant can follow the run only on a GitHub that reports which run a dispatch started (github.com does; older GitHub Enterprise Server does not). Turn includeGrantContext on.'
            }),
            path: 'config.includeGrantContext'
        })
    }

    if (config.ref?.startsWith('refs/tags/')) {
        issues.push({
            code: 'executor.github.ref_is_tag',
            severity: 'warning',
            ...said('executor.github.ref_is_tag', {
                message:
                    'workflow_dispatch runs the workflow file from this ref. Use a branch, and pass the tag as an input.'
            }),
            path: 'config.ref'
        })
    }

    return issues
}

const inputBytes = (values: Record<string, string>) =>
    Object.entries(values).reduce(
        (total, [key, value]) =>
            total + new TextEncoder().encode(key).length + new TextEncoder().encode(value).length,
        0
    )

function requireConfig(raw: unknown): WorkflowDispatchConfig {
    const { config, issues } = readConfig(raw, rendered)
    const [first] = issues

    if (first) {
        const lead = said('github.incomplete', { message: "The action's GitHub settings are incomplete:" })
        const { message, words } = joined([lead, first], [])

        throw notSent({ message, ...(words && { words }) })
    }

    return config as WorkflowDispatchConfig
}

function buildInputs(request: DispatchRequest, config: WorkflowDispatchConfig): Record<string, string> {
    if (request.mapping.kind !== 'inputs' && request.mapping.kind !== 'none') {
        throw notSent(
            said('github.string_inputs', {
                message: 'A GitHub workflow takes string inputs, not a JSON body.'
            })
        )
    }

    const inputs = request.mapping.kind === 'inputs' ? { ...request.mapping.values } : {}

    const [problem] = inputNameProblems(Object.keys(inputs))

    if (problem) {
        const where = said('github.in_mapping', { message: "(in the action's input mapping)" })
        const { message, words } = joined([problem, where], [])

        throw notSent({ message, ...(words && { words }) })
    }

    if (config.includeGrantContext) {
        if (!request.grantContext) {
            throw notSent(
                said('github.no_grant_context', {
                    message: 'This action sends grant_context, but the run has none.'
                })
            )
        }

        inputs[GRANT_CONTEXT_INPUT] = JSON.stringify(request.grantContext)
    }

    const count = Object.keys(inputs).length

    if (count > MAX_INPUTS) {
        const message = `GitHub accepts at most ${MAX_INPUTS} inputs; this run has ${count}.`

        throw notSent(said('github.too_many_inputs', { params: { max: MAX_INPUTS, count }, message }))
    }

    if (inputBytes(inputs) > MAX_INPUT_BYTES) {
        const kb = MAX_INPUT_BYTES / 1024
        const message = `The inputs add up to more than ${kb} KB.`

        throw notSent(said('github.inputs_too_large', { params: { kb }, message }))
    }

    return inputs
}

/** What a preview shows for a ref the action does not name. */
const DEFAULT_REF = '(the default branch, looked up when sent)'

/** Where a workflow is started, and what with: the same when sent and when only shown. */
function dispatchCall(
    { repo, workflow }: WorkflowDispatchConfig,
    ref: string,
    inputs: Record<string, string>,
    runDetails: boolean
) {
    return {
        path: `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
        body: { ref, inputs, ...(runDetails && { return_run_details: true }) }
    }
}

/**
 * Whether the run can only be found by the `grant:<runId>` marker in run-name, which comes from
 * grant_context: a server that predates run details leaves no other way.
 */
const needsMarker = (config: WorkflowDispatchConfig, { resultMode }: DispatchRequest) =>
    !config.includeGrantContext && resultMode !== 'fire_and_forget'

/**
 * The statuses under which a dispatch is refused and nothing else, of those that reach the wording below. It
 * is core's list, which a connector cannot import, less 407: a proxy's own answer says nothing of GitHub.
 */
export const DISPATCH_REFUSALS: ReadonlySet<number> = new Set([
    400, 402, 405, 406, 411, 412, 414, 415, 421, 422, 426, 428, 431, 451
])

/** GitHub quotes the refused value first, which can hold anything, so the input's name is read from the end. */
const NOT_ALLOWED = /^Provided value '[\s\S]*' for input '([^']*)' not in the list of allowed values$/
const MISSING = /^Required input '([A-Za-z0-9_-]{1,100})' not provided$/

/**
 * GitHub's dispatch errors, with the fix for each (11 §17.4). Its words are never repeated: all that is taken
 * from them is an input's name, one Grant sent (in `inputs`) or a plain identifier GitHub says is missing.
 */
async function dispatchError(
    response: Response,
    config: Required<WorkflowDispatchConfig>,
    inputs: Readonly<Record<string, string>>,
    now: Date,
    /** The action names no ref: `config.ref` is the default branch, read from the repository. */
    defaulted: boolean
): Promise<ConnectorError> {
    const { workflow, repo, ref } = config
    const operation = startOf(config)
    const error = await githubError(response, operation, { now })
    const reported = error.options.providerMessage ?? ''
    const refine = ({ message, hint, words }: { message: string; hint: string; words: Words }) =>
        error.amended({ hint, words }, message)
    const sent = (name: string) => Object.hasOwn(inputs, name)

    switch (error.code) {
        case 'not_found':
            return refine(
                said('github.no_workflow', {
                    params: { workflow, repo, ref },
                    message: `GitHub found no workflow ${workflow} in ${repo} on ${ref}.`,
                    hint: `Check the file name, that it exists on ${ref}, and that the App installation includes ${repo}.`
                })
            )
        case 'permission_denied':
            return refine(
                said('github.may_not_run', {
                    params: { repo },
                    message: `The GitHub App may not run workflows in ${repo}.`,
                    hint: 'Give the App the Actions: Read and write permission, then accept it on the installation.'
                })
            )
        case 'auth_failed':
            return tokenRefused(error)
        case 'invalid_request': {
            // Another status, a proxy's 408 say, is no answer about the workflow or what was sent to it, and
            // may follow a run that did start.
            if (!DISPATCH_REFUSALS.has(response.status)) return error

            // First: the value it quotes could read as any of the refusals below.
            if (reported.startsWith("Provided value '")) {
                const name = NOT_ALLOWED.exec(reported)?.[1]
                const hint =
                    'Check the input’s type and options under on.workflow_dispatch.inputs, and map a value it allows.'

                return refine(
                    name !== undefined && sent(name)
                        ? said('github.value_not_allowed', {
                              params: { workflow, name },
                              message: `${workflow} does not allow the value Grant sends for input ${name}.`,
                              hint
                          })
                        : said('github.value_not_allowed_some', {
                              params: { workflow },
                              message: `${workflow} does not allow the value of one of its inputs.`,
                              hint
                          })
                )
            }

            if (/you may only define up to \d+ `?inputs/i.test(reported)) {
                return refine(
                    said('github.too_many_declared', {
                        params: { workflow },
                        message: `GitHub refused ${workflow}: too many workflow_dispatch inputs.`,
                        hint: 'Declare and send fewer inputs, combining some into one JSON input. Older GitHub Enterprise Server versions allow only 10.'
                    })
                )
            }

            if (/failed to parse workflow/i.test(reported)) {
                return refine(
                    said('github.cannot_parse', {
                        params: { workflow, repo, ref },
                        message: `GitHub cannot read ${workflow} on ${ref}: the workflow file has an error.`,
                        hint: `Open the file in ${repo} on ${ref} in GitHub, correct the error it shows, and run again.`
                    })
                )
            }

            if (/on a disabled workflow/i.test(reported)) {
                return refine(
                    said('github.disabled', {
                        params: { workflow, repo },
                        message: `${workflow} is disabled in ${repo}.`,
                        hint: 'Enable it in GitHub: under Actions, choose the workflow and select Enable workflow.'
                    })
                )
            }

            if (/does not have 'workflow_dispatch' trigger/i.test(reported)) {
                return refine(
                    said('github.no_trigger', {
                        params: { workflow },
                        message: `${workflow} cannot be started from Grant.`,
                        hint: 'Add `on: workflow_dispatch` to the workflow.'
                    })
                )
            }

            if (/^No ref found for:/i.test(reported)) {
                if (defaulted) {
                    return refine(
                        said('github.no_default_branch', {
                            params: { ref, repo },
                            message: `GitHub names ${ref} as the default branch of ${repo}, but found no such branch.`,
                            hint: `Check in GitHub that ${repo} has a commit on its default branch, then run again.`
                        })
                    )
                }

                return refine(
                    said('github.no_ref', {
                        params: { ref, repo },
                        message: `GitHub found no branch or tag ${ref} in ${repo}.`,
                        hint: `Set the action’s ref to a branch or tag that exists in ${repo}.`
                    })
                )
            }

            if (/unexpected inputs/i.test(reported)) {
                const quoted = new Set([...reported.matchAll(/"([^"]*)"/g)].map((match) => match[1]))
                const names = Object.keys(inputs).filter((name) => quoted.has(name))
                const cut = reported.length >= MAX_PROVIDER_MESSAGE
                const listed = names.length === 0 ? 'none' : cut ? 'more' : 'all'
                const others = cut ? ', and there may be others' : ''
                const which = names.length > 0 ? ` Not declared: ${names.join(', ')}${others}.` : ''
                const context = config.includeGrantContext ? 'yes' : 'no'

                return refine(
                    said('github.undeclared', {
                        params: { workflow, listed, names, context },
                        message: `${workflow} does not declare every input Grant sends.${which}`,
                        hint: `Declare every input the action sends${context === 'yes' ? ', grant_context too,' : ''} under on.workflow_dispatch.inputs.`
                    })
                )
            }

            if (/required input/i.test(reported)) {
                const name = MISSING.exec(reported)?.[1]

                if (name !== undefined && sent(name)) {
                    return refine(
                        inputs[name] === ''
                            ? said('github.empty_value', {
                                  params: { workflow, name },
                                  message: `${workflow} needs a value for the input ${name}, and the action sends it empty.`,
                                  hint: 'Map it in the action to something that always has a value.'
                              })
                            : said('github.value_refused', {
                                  params: { workflow, name },
                                  message: `GitHub did not accept the value Grant sends for input ${name} of ${workflow}.`,
                                  hint: 'Check that input under on.workflow_dispatch.inputs and what the action maps to it.'
                              })
                    )
                }

                const hint = 'Map that input in the action.'

                return refine(
                    name === undefined
                        ? said('github.input_missing', {
                              params: { workflow },
                              message: `${workflow} needs an input the action does not send.`,
                              hint
                          })
                        : said('github.input_missing_named', {
                              params: { workflow, name },
                              message: `${workflow} needs the input ${name}, which the action does not send.`,
                              hint
                          })
                )
            }

            return refine(
                said('github.refused', {
                    params: { workflow, repo, ref },
                    message: `GitHub refused to start ${workflow}.`,
                    hint: `Open ${workflow} in ${repo} on GitHub and try to start it there on ${ref}: GitHub shows its own reason.`
                })
            )
        }
        default:
            return error
    }
}

/**
 * GitHub refused the installation token itself (revoked, or permissions changed), so it did nothing with the
 * request. The token is forgotten; a retry asks for a new one.
 */
const tokenRefused = (
    error: ConnectorError,
    advice: { hint: string; words: Words } = said('github.token_retry', {
        hint: 'Grant asks for a new token on the next attempt. If this repeats, check the App installation and its permissions.'
    })
) => {
    const refused = said('github.token_refused', { message: 'GitHub refused the installation token.' })
    const { message, hint, words } = joined([refused], [advice])

    return error.amended({ retryable: true, sentToProvider: 'no', hint, ...(words && { words }) }, message)
}

/**
 * For a read: no attempt is promised. The last lookup for a run is followed by none, and its hint is shown
 * with the run's failure, where "the next attempt" would read as another dispatch.
 */
const READ_TOKEN_REFUSED = said('github.token_check', {
    hint: 'If it happens again, check the App installation and its permissions.'
})

const cannotCorrelate = () =>
    notSent(
        said('github.cannot_correlate', {
            message:
                'This GitHub does not say which run a dispatch started, so Grant finds the run by the grant:<run id> marker in its run-name, which needs grant_context.',
            hint: 'Turn includeGrantContext on, declare grant_context in the workflow and put grant:<run id> in its run-name; or use the fire_and_forget result mode.'
        })
    )

const startOf = ({ workflow, repo }: WorkflowDispatchConfig): Operation => ({
    text: `Starting ${workflow} in ${repo}`,
    of: 'start',
    name: workflow,
    repo
})

/** Errors before the dispatch request leave Grant: whatever they say, GitHub never saw the dispatch. */
async function beforeDispatch<T>(log: Logger, step: () => Promise<T>): Promise<T> {
    try {
        return await step()
    } catch (error) {
        if (error instanceof ConnectorError) {
            throw error.options.sentToProvider === 'no' ? error : error.amended({ sentToProvider: 'no' })
        }

        // Anything else is mostly Grant's own cache, database or crypto failing (what GitHub or a proxy
        // answers is a ConnectorError by now). It also happened before the dispatch left, so it must not
        // look like a dispatch that may have started.
        log.warn('Preparing a GitHub request failed unexpectedly', { errorName: classNameOf(error) })
        const { message, hint, words } = said('github.prepare_failed', {
            message: 'Preparing the GitHub request failed.',
            hint: 'Check Grant’s server log, and that its database is up.'
        })

        throw new ConnectorError(
            'unknown',
            message,
            { retryable: true, sentToProvider: 'no', hint, words },
            error
        )
    }
}

const repoOf = (ref: ExternalRef, state: Record<string, unknown> | undefined) => {
    const repo = ref.data?.repo ?? state?.repo

    if (typeof repo !== 'string' || !splitRepo(repo)) {
        throw notSent(
            said('github.no_repo_on_run', {
                message: 'The run does not say which GitHub repository it ran in.'
            })
        )
    }

    return repo
}

/** GitHub's `created` filter takes whole seconds. */
const githubTime = (date: Date) => `${date.toISOString().slice(0, 19)}Z`

export function workflowDispatchExecutor(ctx: ConnectorContext): Executor {
    let client: GitHubClient | undefined
    const github = () => {
        client ??= new GitHubClient(ctx)
        return client
    }

    async function withToken(
        repo: string,
        permissions: Permissions,
        call: (token: string) => Promise<Response>
    ) {
        const response = await call(await github().installationToken(repo, permissions))

        if (response.status === 401) {
            await github().forgetToken(repo, permissions)
        }

        return response
    }

    /** What GitHub's refusal of a call made with an installation token means. */
    async function refusal(
        response: Response,
        operation: Operation,
        tokenHint?: { hint: string; words: Words }
    ) {
        const error = await githubError(response, operation, { now: ctx.clock.now() })

        return error.code === 'auth_failed' ? tokenRefused(error, tokenHint) : error
    }

    async function defaultBranch(repo: string): Promise<string> {
        const operation: Operation = { text: `Reading the default branch of ${repo}`, of: 'branch', repo }
        const response = await withToken(repo, DESCRIBE, (token) =>
            github().request(`/repos/${repo}`, { operation: 'repository', token })
        )

        if (!response.ok) {
            throw await refusal(response, operation, READ_TOKEN_REFUSED)
        }

        const { default_branch } = await jsonOf<{ default_branch: string }>(
            response,
            operation,
            (repository) => typeof repository.default_branch === 'string' && repository.default_branch !== ''
        )

        return default_branch
    }

    return {
        async dispatch(request: DispatchRequest): Promise<DispatchResult> {
            const config = requireConfig(request.config)
            const inputs = buildInputs(request, config)
            const token = await beforeDispatch(ctx.log, () => github().installationToken(config.repo, WRITE))
            const ref = config.ref ?? (await beforeDispatch(ctx.log, () => defaultBranch(config.repo)))
            const isRedirect = (status: number) => [301, 302, 303, 307, 308].includes(status)
            const redirected = (status: number) => {
                const { message, words } = isRedirect(status)
                    ? said('github.redirected', {
                          message:
                              'GitHub redirected the dispatch request. Check the configured API URL and look for the run before retrying.'
                      })
                    : said('github.unexpected_response', {
                          message:
                              'GitHub sent an unexpected dispatch response. Check the provider for the run before retrying.'
                      })

                return new ConnectorError('unknown', message, {
                    retryable: false,
                    sentToProvider: 'unknown',
                    providerStatus: status,
                    words
                })
            }
            const send = async (runDetails: boolean) => {
                try {
                    const { path, body } = dispatchCall(config, ref, inputs, runDetails)
                    const response = await github().request(path, {
                        method: 'POST',
                        operation: 'dispatch',
                        redirect: 'error',
                        token,
                        body
                    })
                    if (response.status >= 300 && response.status < 400) throw redirected(response.status)
                    return response
                } catch (error) {
                    // SafeFetch refuses redirects before reading their response body.
                    if (error instanceof ConnectorError && error.code === 'invalid_request') {
                        const status = error.options.providerStatus
                        if (status !== undefined && status >= 300 && status < 400) throw redirected(status)
                    }
                    throw error
                }
            }
            // Refuse before anything starts rather than start a run Grant cannot follow.
            const marker = needsMarker(config, request)
            let runDetails: boolean
            try {
                runDetails = await github().acceptsRunDetails()
            } catch {
                const { message, hint, words } = said('github.compat_unread', {
                    message: 'Grant could not read GitHub dispatch compatibility settings.',
                    hint: 'Check the connector cache and retry when it is available.'
                })

                throw new ConnectorError('unavailable', message, {
                    retryable: true,
                    sentToProvider: 'no',
                    hint,
                    words
                })
            }

            if (!runDetails && marker) {
                throw cannotCorrelate()
            }

            let response = await send(runDetails)

            if (runDetails && response.status === 422 && (await refusesRunDetailsKey(response))) {
                // A server that predates run details refused the key, so it started nothing: send the
                // dispatch again without it, and find the run by correlation (D-11.18).
                await github().rememberNoRunDetails()

                if (marker) {
                    throw cannotCorrelate()
                }

                response = await send(false)
                runDetails = false
            }
            const state = { repo: config.repo, workflow: config.workflow }

            if (response.status === 200) {
                const body = await jsonOf<{ workflow_run_id?: number; html_url?: string }>(
                    response,
                    startOf(config),
                    // Any object: GitHub accepted the dispatch, and without a run id the run is looked for.
                    () => true,
                    {
                        // A run may have started: it is looked for, never dispatched again.
                        sentToProvider: 'unknown',
                        hint: said('github.check_run_and_url', {
                            hint: 'Check GitHub for the run before starting another one, and that the connection’s API URL reaches GitHub directly.'
                        })
                    }
                )

                if (typeof body.workflow_run_id === 'number') {
                    return {
                        externalRef: {
                            id: String(body.workflow_run_id),
                            ...(body.html_url && { url: body.html_url }),
                            data: { repo: config.repo }
                        },
                        state
                    }
                }
            }

            if (response.ok) {
                // 204 from a GitHub Enterprise Server without run details: find the run by its title, and
                // do not ask this server for run details again. Any other answer that names no run is
                // looked for too, but one odd answer says nothing about the server.
                if (runDetails && response.status === 204) {
                    await github().rememberNoRunDetails()
                }

                return { needsCorrelation: true, state }
            }

            if (response.status === 401) {
                await github().forgetToken(config.repo, WRITE)
            }

            const sent = { ...config, ref }

            throw await dispatchError(response, sent, inputs, ctx.clock.now(), config.ref === undefined)
        },

        async preview(request: DispatchRequest): Promise<DispatchPreview> {
            return beforeDispatch(ctx.log, async () => {
                const config = requireConfig(request.config)
                // Whatever token the context came with, the request is measured with one as long as a run's
                // own, as GitHub's limit counts it, and shown with the mask.
                const { grantContext } = request
                const inputsWith = (token: string) =>
                    buildInputs(
                        { ...request, ...(grantContext && { grantContext: { ...grantContext, token } }) },
                        config
                    )
                inputsWith('x'.repeat(RUN_TOKEN_LENGTH))
                const inputs = inputsWith(MASK)
                const runDetails = await github().acceptsRunDetails()

                if (!runDetails && needsMarker(config, request)) {
                    throw cannotCorrelate()
                }

                const { path, body } = dispatchCall(config, config.ref ?? DEFAULT_REF, inputs, runDetails)
                const sent = github().requestOf(path, { method: 'POST', token: MASK, body })
                const notes = ['GitHub’s token is asked for when the run is sent.']

                if (config.ref === undefined) {
                    notes.push(
                        'The action names no ref: the default branch is looked up when the run is sent.'
                    )
                }

                // A preview keeps nothing and is given an empty memory, so it cannot know which server it is.
                if (github().config.apiUrl !== PUBLIC_API) {
                    notes.push(
                        `An older GitHub Enterprise Server refuses return_run_details, which Grant finds out when it sends: it then ${
                            needsMarker(config, request)
                                ? 'does not start the run, as it could not find it without grant_context'
                                : 'sends the request without it'
                        }.`
                    )
                }

                // As the URL travels, which is how a `Request` writes it.
                return { request: { ...sent, url: new URL(sent.url).href }, secrets: [], notes }
            })
        },

        async status(ref: ExternalRef, state): Promise<StatusReport> {
            const repo = repoOf(ref, state)
            const response = await withToken(repo, READ, (token) =>
                github().request(`/repos/${repo}/actions/runs/${encodeURIComponent(ref.id)}`, {
                    operation: 'status',
                    token
                })
            )

            const operation: Operation = { text: `Reading GitHub run ${ref.id}`, of: 'run', name: ref.id }

            if (!response.ok) {
                throw await refusal(response, operation, READ_TOKEN_REFUSED)
            }

            return mapWorkflowRun(
                await jsonOf<WorkflowRunJson>(
                    response,
                    operation,
                    // Without a conclusion a completed run would read as failed, which is final.
                    (run) =>
                        run.status === 'completed'
                            ? typeof run.conclusion === 'string'
                            : typeof run.status === 'string' || run.status === null
                )
            )
        },

        async cancel(ref: ExternalRef): Promise<void> {
            const repo = repoOf(ref, undefined)
            const response = await withToken(repo, WRITE, (token) =>
                github().request(`/repos/${repo}/actions/runs/${encodeURIComponent(ref.id)}/cancel`, {
                    method: 'POST',
                    operation: 'cancel',
                    token
                })
            )

            if (!response.ok) {
                const error = await refusal(response, {
                    text: `Cancelling GitHub run ${ref.id}`,
                    of: 'cancel',
                    name: ref.id
                })

                if (error.code !== 'conflict') throw error

                if (/that is completed/i.test(error.options.providerMessage ?? '')) {
                    const { message, hint, words } = said('github.already_finished', {
                        params: { id: ref.id },
                        message: `GitHub did not cancel run ${ref.id}: it has already finished.`,
                        hint: 'Nothing needs cancelling: open the run in GitHub to see how it ended.'
                    })

                    throw error.amended({ hint, words }, message)
                }

                throw error.amended(
                    said('github.see_run_state', {
                        hint: 'Open the run in GitHub to see its state: it may have finished just now.'
                    })
                )
            }
        },

        async correlate(request: DispatchRequest, since: Date): Promise<ExternalRef | undefined> {
            const config = requireConfig(request.config)

            // Without grant_context no run carries a marker: no search could find this one, or show that there
            // is none.
            if (!config.includeGrantContext) {
                throw inconclusive(
                    said('github.no_context_to_search', {
                        message:
                            'This action sends no grant_context, so its runs carry no grant:<run id> marker, and finding none cannot show that none was started.',
                        hint: 'Check the repository’s Actions for the run before running the action again. Turn includeGrantContext on, declare grant_context and put grant:<run id> in the run-name, so that Grant can find later ones.'
                    })
                )
            }
            // A minute of slack for clock drift between Grant and GitHub.
            const from = githubTime(new Date(since.getTime() - 60_000))
            const created = `${from}..${githubTime(new Date(since.getTime() + CORRELATION_SPAN_MS))}`
            const id = request.run.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            const marker = new RegExp(`(^|[^0-9a-z-])grant:${id}(?![0-9a-z-])`, 'i')

            try {
                const operation: Operation = {
                    text: `Looking for the run of ${config.workflow}`,
                    of: 'search',
                    name: config.workflow
                }
                // Entries that could not be read: one of them may have been the run.
                let unread = false
                // Pages beyond the last one read: the run may be on one of them.
                let capped = true
                // A run that carries no run's marker: in a workflow without run-name, it may be this one.
                let unmarked = false

                // A busy workflow can start more runs in the window than one page holds.
                for (let page = 1; page <= CORRELATION_PAGES; page++) {
                    const query = new URLSearchParams({
                        event: 'workflow_dispatch',
                        created,
                        per_page: String(CORRELATION_PAGE_SIZE),
                        page: String(page)
                    })
                    const response = await withToken(config.repo, READ, (token) =>
                        github().request(
                            `/repos/${config.repo}/actions/workflows/${encodeURIComponent(config.workflow)}/runs?${query}`,
                            { operation: 'correlate', token }
                        )
                    )

                    if (!response.ok) {
                        throw await refusal(response, operation, READ_TOKEN_REFUSED)
                    }

                    const { workflow_runs } = await jsonOf<{
                        workflow_runs: Array<{
                            id?: unknown
                            display_title?: string
                            html_url?: string
                        } | null>
                    }>(response, operation, (answer) => Array.isArray(answer.workflow_runs))
                    const usable = workflow_runs.filter((entry) => typeof entry?.id === 'number')
                    const run = usable.find((entry) => marker.test(entry?.display_title ?? ''))

                    unread ||= usable.length < workflow_runs.length
                    unmarked ||= usable.some((entry) => !ANY_MARKER.test(entry?.display_title ?? ''))

                    if (run) {
                        return {
                            id: String(run.id),
                            ...(run.html_url && { url: run.html_url }),
                            data: { repo: config.repo }
                        }
                    }

                    if (workflow_runs.length < CORRELATION_PAGE_SIZE) {
                        capped = false
                        break
                    }
                }

                // Finding nothing says that nothing started only where the run would have been found.
                if (unmarked) {
                    throw inconclusive(
                        said('github.unmarked_run', {
                            params: { workflow: config.workflow },
                            message: `A run of ${config.workflow} created around this dispatch carries no grant:<run id> marker at all, and it may be this one: Grant cannot tell whether one was started.`,
                            hint: 'Check the repository’s Actions for the run before running the action again. Put grant:<run id> in the workflow’s run-name, so that Grant can find later ones.'
                        })
                    )
                }
                if (capped) {
                    const count = CORRELATION_PAGES * CORRELATION_PAGE_SIZE

                    throw inconclusive(
                        said('github.capped', {
                            params: { count, workflow: config.workflow },
                            message: `Grant read ${count} runs of ${config.workflow} without finding this one, and there may be more: it cannot tell whether one was started.`,
                            hint: 'Check the repository’s Actions for the run before running the action again.'
                        })
                    )
                }
                if (unread) {
                    throw unusableAnswer(operation, INCOMPLETE, 200)
                }

                return undefined
            } catch (error) {
                if (error instanceof ConnectorError && error.code === 'rate_limited') {
                    throw error.amended({
                        ...said('github.wait_then_look', {
                            hint: 'Wait for the rate limit, then look for the existing run in GitHub. Start another run only if nothing started.'
                        }),
                        hintLooksFirst: true
                    })
                }
                throw error
            }
        },

        snippet,

        validate: validateWorkflowDispatch
    }
}
