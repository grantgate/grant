// SPDX-License-Identifier: Apache-2.0
// The `github.workflow_dispatch` executor (.plan/11 §17.4). Dispatch is not idempotent on GitHub, so every
// error says whether the request reached GitHub (D-11.13), and correlation relies only on the
// `grant:<runId>` marker in the run's display title (D-11.5).

import {
    type ConnectorContext,
    ConnectorError,
    type DispatchRequest,
    type DispatchResult,
    type Executor,
    type ExecutorValidationInput,
    type ExternalRef,
    type StatusReport,
    type ValidationIssue
} from '@grantgate/connector-sdk'
import { GitHubClient, type Permissions, splitRepo } from './client.ts'
import { GRANT_CONTEXT_INPUT, MAX_INPUT_BYTES, MAX_INPUTS } from './limits.ts'
import { snippet } from './snippet.ts'
import { mapWorkflowRun, type WorkflowRunJson } from './status.ts'

/**
 * A server that predates run details refuses the key itself. An input the user happened to name
 * `return_run_details` also shows up in a 422 ("Unexpected inputs provided"), which is not that.
 */
const refusesRunDetailsKey = (body: string) =>
    /return_run_details/.test(body) && !/unexpected inputs|required input/i.test(body)

/** Up to 500 runs of the same workflow in the correlation window. */
const CORRELATION_PAGES = 5
const CORRELATION_PAGE_SIZE = 100

/** GitHub's rule for workflow_dispatch input names. */
const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/

const WRITE: Permissions = { actions: 'write' }
const READ: Permissions = { actions: 'read' }

export interface WorkflowDispatchConfig {
    repo: string
    workflow: string
    ref: string
    includeGrantContext: boolean
}

const notSent = (message: string, hint?: string) =>
    new ConnectorError('invalid_request', message, {
        retryable: false,
        sentToProvider: 'no',
        ...(hint && { hint })
    })

/** Reads the config as the action stores it; problems become validation issues. */
function readConfig(config: unknown): { config: Partial<WorkflowDispatchConfig>; issues: ValidationIssue[] } {
    const raw = (config ?? {}) as Record<string, unknown>
    const issues: ValidationIssue[] = []
    const error = (code: string, message: string, path: string) =>
        issues.push({ code: `executor.github.${code}`, severity: 'error', message, path })

    if (typeof raw.repo !== 'string' || !splitRepo(raw.repo)) {
        error('invalid_repo', 'Choose the repository as owner/name.', 'config.repo')
    }

    if (typeof raw.workflow !== 'string' || raw.workflow.trim() === '' || raw.workflow.includes('/')) {
        error('workflow_required', 'Choose the workflow file, such as deploy.yml.', 'config.workflow')
    }

    if (typeof raw.ref !== 'string' || raw.ref.trim() === '') {
        error('ref_required', 'Set the branch the workflow runs on.', 'config.ref')
    }

    if (raw.includeGrantContext !== undefined && typeof raw.includeGrantContext !== 'boolean') {
        error(
            'invalid_include_grant_context',
            'includeGrantContext must be true or false.',
            'config.includeGrantContext'
        )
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
    const { config, issues } = readConfig(input.config)
    const keys = input.mappingKeys
    const count = keys.length + (config.includeGrantContext ? 1 : 0)

    for (const key of keys.filter((name) => !INPUT_NAME.test(name))) {
        issues.push({
            code: 'executor.github.invalid_input_name',
            severity: 'error',
            message: `"${key}" cannot be a GitHub workflow input. Use letters, digits, - and _, starting with a letter or _.`,
            path: 'mapping'
        })
    }

    if (keys.includes(GRANT_CONTEXT_INPUT)) {
        issues.push({
            code: 'executor.github.reserved_input',
            severity: 'error',
            message: `"${GRANT_CONTEXT_INPUT}" is set by Grant. Rename this input.`,
            path: 'mapping'
        })
    }

    if (count > MAX_INPUTS) {
        issues.push({
            code: 'executor.github.too_many_inputs',
            severity: 'error',
            message: `GitHub accepts at most ${MAX_INPUTS} inputs; this action sends ${count}${
                config.includeGrantContext ? ` including ${GRANT_CONTEXT_INPUT}` : ''
            }. Combine some into one JSON input.`,
            path: 'mapping'
        })
    }

    if (input.sampleValues && inputBytes(input.sampleValues) > MAX_INPUT_BYTES) {
        issues.push({
            code: 'executor.github.inputs_too_large',
            severity: 'error',
            message: `The inputs add up to more than ${MAX_INPUT_BYTES / 1024} KB. Send less, or let the workflow fetch it.`,
            path: 'mapping'
        })
    }

    if (input.resultMode === 'callback' && !config.includeGrantContext) {
        issues.push({
            code: 'executor.github.callback_needs_context',
            severity: 'error',
            message: 'The callback result mode needs grant_context. Turn includeGrantContext on.',
            path: 'config.includeGrantContext'
        })
    }

    if (config.ref?.startsWith('refs/tags/')) {
        issues.push({
            code: 'executor.github.ref_is_tag',
            severity: 'warning',
            message:
                'workflow_dispatch runs the workflow file from this ref. Use a branch, and pass the tag as an input.',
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
    const { config, issues } = readConfig(raw)
    const [first] = issues

    if (first) {
        throw notSent(`The action's GitHub settings are incomplete: ${first.message}`)
    }

    return config as WorkflowDispatchConfig
}

function buildInputs(request: DispatchRequest, config: WorkflowDispatchConfig): Record<string, string> {
    if (request.mapping.kind !== 'inputs' && request.mapping.kind !== 'none') {
        throw notSent('A GitHub workflow takes string inputs, not a JSON body.')
    }

    const inputs = request.mapping.kind === 'inputs' ? { ...request.mapping.values } : {}

    const invalid = Object.keys(inputs).find((name) => !INPUT_NAME.test(name))

    if (invalid !== undefined) {
        throw notSent(`"${invalid}" cannot be a GitHub workflow input. Rename it in the action.`)
    }

    if (GRANT_CONTEXT_INPUT in inputs) {
        throw notSent(`"${GRANT_CONTEXT_INPUT}" is set by Grant. Rename this input in the action.`)
    }

    if (config.includeGrantContext) {
        if (!request.grantContext) {
            throw notSent('This action sends grant_context, but the run has none.')
        }

        inputs[GRANT_CONTEXT_INPUT] = JSON.stringify(request.grantContext)
    }

    if (Object.keys(inputs).length > MAX_INPUTS) {
        throw notSent(
            `GitHub accepts at most ${MAX_INPUTS} inputs; this run has ${Object.keys(inputs).length}.`
        )
    }

    if (inputBytes(inputs) > MAX_INPUT_BYTES) {
        throw notSent(`The inputs add up to more than ${MAX_INPUT_BYTES / 1024} KB.`)
    }

    return inputs
}

/** GitHub's dispatch errors, with the fix for each (11 §17.4). */
async function dispatchError(
    response: Response,
    config: WorkflowDispatchConfig,
    now: Date
): Promise<ConnectorError> {
    const operation = `Starting ${config.workflow} in ${config.repo}`
    const error = await ConnectorError.fromResponse(response, operation, { now })
    const said = error.options.providerMessage ?? ''
    const refine = (message: string, hint: string) =>
        new ConnectorError(error.code, message, { ...error.options, hint })

    switch (error.code) {
        case 'not_found':
            return refine(
                `GitHub found no workflow ${config.workflow} in ${config.repo} on ${config.ref}.`,
                `Check the file name, that it exists on ${config.ref}, and that the App installation includes ${config.repo}.`
            )
        case 'permission_denied':
            return refine(
                `The GitHub App may not run workflows in ${config.repo}.`,
                'Give the App the Actions: Read and write permission, then accept it on the installation.'
            )
        case 'auth_failed':
            // GitHub refused the installation token itself (revoked, or permissions changed), so it started
            // nothing. The token is forgotten; a retry asks for a new one.
            return new ConnectorError('auth_failed', 'GitHub refused the installation token.', {
                ...error.options,
                retryable: true,
                sentToProvider: 'no',
                hint: 'Grant asks for a new token on the next attempt. If this repeats, check the App installation and its permissions.'
            })
        case 'invalid_request':
            if (/workflow_dispatch/i.test(said)) {
                return refine(
                    `${config.workflow} cannot be started from Grant.`,
                    'Add `on: workflow_dispatch` to the workflow.'
                )
            }

            if (/unexpected inputs/i.test(said)) {
                return refine(
                    `${config.workflow} does not declare every input Grant sends: ${said}`,
                    'Declare the inputs as the snippet in the action builder shows.'
                )
            }

            if (/required input/i.test(said)) {
                return refine(
                    `${config.workflow} needs an input the action does not send: ${said}`,
                    'Map that input in the action.'
                )
            }

            return refine(
                `GitHub refused to start ${config.workflow}: ${said}`,
                `Check that ${config.ref} exists.`
            )
        default:
            return error
    }
}

/** Errors before the dispatch request leave Grant: whatever they say, GitHub never saw the dispatch. */
async function beforeDispatch<T>(step: () => Promise<T>): Promise<T> {
    try {
        return await step()
    } catch (error) {
        if (error instanceof ConnectorError && error.options.sentToProvider !== 'no') {
            throw new ConnectorError(error.code, error.message, { ...error.options, sentToProvider: 'no' })
        }

        throw error
    }
}

const repoOf = (ref: ExternalRef, state: Record<string, unknown> | undefined) => {
    const repo = ref.data?.repo ?? state?.repo

    if (typeof repo !== 'string' || !splitRepo(repo)) {
        throw notSent('The run does not say which GitHub repository it ran in.')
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

    return {
        async dispatch(request: DispatchRequest): Promise<DispatchResult> {
            const config = requireConfig(request.config)
            const inputs = buildInputs(request, config)
            const token = await beforeDispatch(() => github().installationToken(config.repo, WRITE))
            const send = (runDetails: boolean) =>
                github().request(
                    `/repos/${config.repo}/actions/workflows/${encodeURIComponent(config.workflow)}/dispatches`,
                    {
                        method: 'POST',
                        operation: 'dispatch',
                        token,
                        body: { ref: config.ref, inputs, ...(runDetails && { return_run_details: true }) }
                    }
                )
            let response = await send(await github().acceptsRunDetails())

            if (response.status === 422 && refusesRunDetailsKey(await response.clone().text())) {
                // A server that predates run details refused the key, so it started nothing: send the
                // dispatch again without it, and find the run by correlation (D-11.18).
                await github().rememberNoRunDetails()
                response = await send(false)
            }
            const state = { repo: config.repo, workflow: config.workflow }

            if (response.status === 200) {
                const body = (await response.json()) as { workflow_run_id?: number; html_url?: string }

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
                // 204 from a GitHub Enterprise Server without run details: find the run by its title.
                return { needsCorrelation: true, state }
            }

            if (response.status === 401) {
                await github().forgetToken(config.repo, WRITE)
            }

            throw await dispatchError(response, config, ctx.clock.now())
        },

        async status(ref: ExternalRef, state): Promise<StatusReport> {
            const repo = repoOf(ref, state)
            const response = await withToken(repo, READ, (token) =>
                github().request(`/repos/${repo}/actions/runs/${encodeURIComponent(ref.id)}`, {
                    operation: 'status',
                    token
                })
            )

            if (!response.ok) {
                throw await ConnectorError.fromResponse(response, `Reading GitHub run ${ref.id}`, {
                    now: ctx.clock.now()
                })
            }

            return mapWorkflowRun((await response.json()) as WorkflowRunJson)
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
                throw await ConnectorError.fromResponse(response, `Cancelling GitHub run ${ref.id}`, {
                    now: ctx.clock.now()
                })
            }
        },

        async correlate(request: DispatchRequest, since: Date): Promise<ExternalRef | undefined> {
            const config = requireConfig(request.config)
            // A minute of slack for clock drift between Grant and GitHub.
            const created = githubTime(new Date(since.getTime() - 60_000))
            const id = request.run.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            const marker = new RegExp(`(^|[^0-9a-z-])grant:${id}(?![0-9a-z-])`, 'i')

            // A busy workflow can start more runs in the window than one page holds.
            for (let page = 1; page <= CORRELATION_PAGES; page++) {
                const query = new URLSearchParams({
                    event: 'workflow_dispatch',
                    created: `>=${created}`,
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
                    throw await ConnectorError.fromResponse(
                        response,
                        `Looking for the run of ${config.workflow}`,
                        {
                            now: ctx.clock.now()
                        }
                    )
                }

                const { workflow_runs = [] } = (await response.json()) as {
                    workflow_runs?: Array<{ id: number; display_title?: string; html_url?: string }>
                }
                const run = workflow_runs.find((candidate) => marker.test(candidate.display_title ?? ''))

                if (run) {
                    return {
                        id: String(run.id),
                        ...(run.html_url && { url: run.html_url }),
                        data: { repo: config.repo }
                    }
                }

                if (workflow_runs.length < CORRELATION_PAGE_SIZE) {
                    return undefined
                }
            }

            return undefined
        },

        snippet,

        validate: validateWorkflowDispatch
    }
}
