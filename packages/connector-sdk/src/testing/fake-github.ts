// SPDX-License-Identifier: Apache-2.0
// In-memory GitHub API for connector tests (.plan/11 §15.2): App JWT validation, installations and
// access tokens, workflow dispatch with or without run details, workflow runs, cancel, and signed
// webhook deliveries. It checks what the real API checks, so a connector that passes here sends real
// requests GitHub accepts.

import { base64UrlDecode, hmacSha256, toHex, toPem } from '../crypto.ts'
import { FakeNetworkFailure, type FakeServer } from './context.ts'

export interface FakeWorkflow {
    /** Declared `workflow_dispatch` inputs; undefined accepts any. */
    inputs?: readonly string[]
    required?: readonly string[]
    /** The workflow's `run-name` evaluated on the inputs; undefined uses the workflow name. */
    runName?: (inputs: Record<string, string>) => string
    /** Its `name:`, the file name unless given. */
    name?: string
    /** `active` unless given. */
    state?: string
    /** The file's text on a ref, or on any; one that declares `inputs` unless given. */
    content?: string | ((ref: string) => string)
}

export interface FakeRepo {
    installationId: number
    workflows: Record<string, FakeWorkflow>
    /** `main` unless given. */
    defaultBranch?: string
    /** What the installation's owner has approved, for all its repositories: all the App asks for unless given. */
    granted?: Readonly<Record<string, string>>
    private?: boolean
    archived?: boolean
    disabled?: boolean
    branches?: readonly (string | { name: string; protected?: boolean })[]
    tags?: readonly string[]
}

export interface FakeGitHubOptions {
    url?: string
    clientId?: string
    /** `owner/name` → repo. */
    repos?: Record<string, FakeRepo>
    /** What the App asks of an installation: Actions to read and write, with metadata, unless given. */
    permissions?: Readonly<Record<string, string>>
    /** Installations an owner has suspended. */
    suspended?: readonly number[]
    /** Installations on enterprise accounts, which are given no repositories. */
    enterprise?: readonly number[]
    /** The most a page of a list holds, under what is asked for: GitHub may answer fewer than that. */
    pageSize?: number
    /** false behaves like a GitHub Enterprise Server without run details: dispatch answers 204. */
    returnRunDetails?: boolean
    /** An older server that refuses `return_run_details` as an unknown key (422). */
    rejectsRunDetailsKey?: boolean
    now?: () => Date
}

export interface FakeRun {
    id: number
    repo: string
    workflow: string
    ref: string
    inputs: Record<string, string>
    event: 'workflow_dispatch'
    status: 'queued' | 'in_progress' | 'waiting' | 'completed'
    conclusion: string | null
    displayTitle: string
    createdAt: Date
    htmlUrl: string
}

export type FakeRoute =
    | 'repository'
    | 'app'
    | 'installations'
    | 'installation'
    | 'token'
    | 'dispatch'
    | 'runs'
    | 'run'
    | 'cancel'
    | 'installationRepositories'
    | 'workflows'
    | 'contents'
    | 'branches'
    | 'tags'

export type FakeFailure =
    | { status: number; body?: unknown; headers?: Record<string, string>; afterAccept?: boolean }
    | { network: 'connect' | 'timeout'; afterAccept?: boolean }

export interface FakeGitHub extends FakeServer {
    clientId: string
    privateKeyPem: string
    /** The same key as PKCS#1, the format GitHub downloads. */
    privateKeyPkcs1Pem: string
    runs: FakeRun[]
    counts: { jwt: number; installation: number; token: number; dispatch: number; runsPages: number }
    /** The next request to `route` fails this way; `afterAccept` lets the dispatch happen first. */
    failNext(route: FakeRoute, failure: FakeFailure): void
    updateRun(id: number, change: Partial<Pick<FakeRun, 'status' | 'conclusion'>>): FakeRun
    /** A webhook delivery as GitHub sends it, signed with `secret`. */
    webhook(event: string, payload: unknown, secret: string, deliveryId?: string): Promise<Request>
    workflowRunPayload(run: FakeRun, action: 'requested' | 'in_progress' | 'completed'): unknown
}

/** The workflow file of one that gives no text of its own. */
const fileOf = ({ inputs = [], required = [] }: FakeWorkflow) =>
    [
        'on:',
        '  workflow_dispatch:',
        ...(inputs.length > 0 ? ['    inputs:'] : []),
        ...inputs.map((input) => `      ${input}: { required: ${required.includes(input)} }`)
    ].join('\n')

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
    })

const notFound = () =>
    json({ message: 'Not Found', documentation_url: 'https://docs.github.com/rest', status: '404' }, 404)

/** Reads the RSAPrivateKey out of a PKCS#8 PrivateKeyInfo. */
function pkcs8ToPkcs1(pkcs8: Uint8Array): Uint8Array {
    let offset = 0
    const readHeader = () => {
        offset++ // tag
        let length = pkcs8[offset++] as number

        if (length & 0x80) {
            const count = length & 0x7f
            length = 0

            for (let i = 0; i < count; i++) {
                length = (length << 8) | (pkcs8[offset++] as number)
            }
        }

        return length
    }

    readHeader() // PrivateKeyInfo SEQUENCE
    // `offset += readHeader()` would add to the offset read before the header was consumed.
    for (let field = 0; field < 2; field++) {
        const skip = readHeader() // version INTEGER, then AlgorithmIdentifier SEQUENCE
        offset += skip
    }

    const length = readHeader() // OCTET STRING

    return pkcs8.slice(offset, offset + length)
}

const PERMISSION_LEVEL = { read: 1, write: 2 } as const

export async function fakeGitHub(options: FakeGitHubOptions = {}): Promise<FakeGitHub> {
    const url = options.url ?? 'https://api.github.test'
    const webUrl = 'https://github.test'
    const clientId = options.clientId ?? 'Iv1.fakeclientid'
    const now = options.now ?? (() => new Date())
    const repos = options.repos ?? {
        'acme/app': { installationId: 41, workflows: { 'deploy.yml': {} } }
    }
    const asked = options.permissions ?? { actions: 'write', metadata: 'read' }
    /** What the owner of an installation has approved: one thing, whichever of its repositories says it. */
    const grantedTo = (installationId: number) => {
        const said = Object.values(repos).flatMap((repo) =>
            repo.installationId === installationId && repo.granted ? [repo.granted] : []
        )

        if (new Set(said.map((each) => JSON.stringify(Object.entries(each).sort()))).size > 1) {
            throw new Error(
                `The repositories of installation ${installationId} are granted different permissions. Give them the same, or set "granted" on one of them.`
            )
        }

        if (options.enterprise?.includes(installationId)) return { enterprise_administration: 'write' }

        return said[0] ?? asked
    }
    // A fake set up wrongly says so at once, not in the middle of a request.
    for (const repo of Object.values(repos)) grantedTo(repo.installationId)
    const keys = (await crypto.subtle.generateKey(
        {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256'
        },
        true,
        ['sign', 'verify']
    )) as CryptoKeyPair
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey))
    const tokens = new Map<
        string,
        {
            installationId: number
            repositories?: string[]
            permissions: Record<string, string>
            expiresAt: number
        }
    >()
    const failures = new Map<FakeRoute, FakeFailure>()
    const runs: FakeRun[] = []
    const counts = { jwt: 0, installation: 0, token: 0, dispatch: 0, runsPages: 0 }
    let nextRunId = 9001
    let nextToken = 1

    async function verifyJwt(request: Request): Promise<boolean> {
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
        const [header, claims, signature] = token.split('.')

        if (!header || !claims || !signature) {
            return false
        }

        const valid = await crypto.subtle.verify(
            'RSASSA-PKCS1-v1_5',
            keys.publicKey,
            base64UrlDecode(signature) as Uint8Array<ArrayBuffer>,
            new TextEncoder().encode(`${header}.${claims}`)
        )
        const { alg } = JSON.parse(new TextDecoder().decode(base64UrlDecode(header))) as { alg?: string }
        const { iss, iat, exp } = JSON.parse(new TextDecoder().decode(base64UrlDecode(claims))) as {
            iss?: unknown
            iat?: number
            exp?: number
        }
        const seconds = Math.floor(now().getTime() / 1000)

        // GitHub: iss is the client id (or app id), iat may be up to 60 s ahead, exp at most 10 min later.
        return (
            valid &&
            alg === 'RS256' &&
            iss === clientId &&
            typeof iat === 'number' &&
            typeof exp === 'number' &&
            iat <= seconds + 60 &&
            exp > seconds &&
            exp - iat <= 600
        )
    }

    /** The installation token's grant for `repo`, or the error GitHub would answer. */
    function authorize(
        request: Request,
        repo: string,
        permission: 'read' | 'write',
        scope = 'actions'
    ): Response | undefined {
        const token = request.headers.get('authorization')?.replace(/^(Bearer|token) /, '') ?? ''
        const grant = tokens.get(token)

        if (!grant || grant.expiresAt <= now().getTime()) {
            return json({ message: 'Bad credentials', status: '401' }, 401)
        }

        const name = repo.split('/')[1] as string

        if (repos[repo]?.installationId !== grant.installationId) {
            return notFound()
        }

        if (grant.repositories && !grant.repositories.includes(name)) {
            return notFound()
        }

        const level = grant.permissions[scope] as keyof typeof PERMISSION_LEVEL | undefined

        if (!level || PERMISSION_LEVEL[level] < PERMISSION_LEVEL[permission]) {
            return json({ message: 'Resource not accessible by integration', status: '403' }, 403)
        }

        return undefined
    }

    /**
     * One page of `items`, as `per_page` (30 unless said, 100 at most) and `page` ask for it, with the `Link`
     * header that says whether another follows.
     */
    function paged<T>(request: Request, items: readonly T[]) {
        const link = new URL(request.url)
        const size = Math.min(Number(link.searchParams.get('per_page') ?? 30), options.pageSize ?? 100, 100)
        const page = Number(link.searchParams.get('page') ?? 1)
        const headers: Record<string, string> = {}

        if (page * size < items.length) {
            link.searchParams.set('page', String(page + 1))
            headers.link = `<${link.href}>; rel="next"`
        }

        return { items: items.slice((page - 1) * size, page * size), headers }
    }

    /** What an installation token reads of the repositories it is for. */
    function installationRepositories(request: Request, failure?: FakeFailure) {
        if (failure) return fail(failure)

        const token = request.headers.get('authorization')?.replace(/^(Bearer|token) /, '') ?? ''
        const grant = tokens.get(token)

        if (!grant || grant.expiresAt <= now().getTime()) {
            return json({ message: 'Bad credentials', status: '401' }, 401)
        }

        if (!grant.permissions.metadata) {
            return json({ message: 'Resource not accessible by integration', status: '403' }, 403)
        }

        const all = Object.entries(repos).filter(
            ([name, repo]) =>
                repo.installationId === grant.installationId &&
                (!grant.repositories || grant.repositories.includes(name.split('/')[1] as string))
        )
        const page = paged(request, all)

        return json(
            {
                total_count: all.length,
                repositories: page.items.map(([name, repo]) => ({
                    full_name: name,
                    private: repo.private === true,
                    archived: repo.archived === true,
                    disabled: repo.disabled === true,
                    default_branch: repo.defaultBranch ?? 'main'
                }))
            },
            200,
            page.headers
        )
    }

    /** A repository's workflows, branches or tags, to a token that may read them. */
    function repositoryList(
        request: Request,
        name: string,
        what: 'workflows' | 'branches' | 'tags',
        failure?: FakeFailure
    ) {
        if (failure) return fail(failure)

        const scope = { workflows: 'actions', branches: 'contents', tags: 'metadata' }[what]
        const denied = authorize(request, name, 'read', scope)

        if (denied) return denied

        const repo = repos[name] as FakeRepo

        if (what === 'workflows') {
            const all = Object.entries(repo.workflows)

            const page = paged(request, all)

            return json(
                {
                    total_count: all.length,
                    workflows: page.items.map(([file, workflow], index) => ({
                        id: index + 1,
                        name: workflow.name ?? file,
                        path: `.github/workflows/${file}`,
                        state: workflow.state ?? 'active'
                    }))
                },
                200,
                page.headers
            )
        }

        const named = (
            what === 'branches' ? (repo.branches ?? [repo.defaultBranch ?? 'main']) : (repo.tags ?? [])
        ).map((each) => (typeof each === 'string' ? { name: each, protected: false } : each))

        const page = paged(request, named)

        return json(page.items, 200, page.headers)
    }

    /** A workflow file as the contents API gives it: base64 in lines of 60. */
    function contents(request: Request, name: string, file: string, failure?: FakeFailure) {
        if (failure) return fail(failure)

        const denied = authorize(request, name, 'read', 'contents')

        if (denied) return denied

        const repo = repos[name] as FakeRepo
        const branch = repo.defaultBranch ?? 'main'
        const ref = new URL(request.url).searchParams.get('ref') ?? branch
        const refs = [
            branch,
            ...(repo.branches ?? []).map((each) => (typeof each === 'string' ? each : each.name)),
            ...(repo.tags ?? [])
        ]
        const workflow = repo.workflows[file]

        if (!workflow || !refs.includes(ref)) return notFound()

        const { content = fileOf(workflow) } = workflow
        const bytes = new TextEncoder().encode(typeof content === 'function' ? content(ref) : content)
        const base64 = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))

        return json({
            type: 'file',
            name: file,
            path: `.github/workflows/${file}`,
            size: bytes.length,
            encoding: 'base64',
            content: base64.replace(/.{60}/g, '$&\n')
        })
    }

    function runJson(run: FakeRun) {
        return {
            id: run.id,
            name: run.workflow,
            display_title: run.displayTitle,
            event: run.event,
            status: run.status,
            conclusion: run.conclusion,
            head_branch: run.ref,
            html_url: run.htmlUrl,
            created_at: run.createdAt.toISOString(),
            updated_at: now().toISOString(),
            repository: { full_name: run.repo }
        }
    }

    async function dispatch(request: Request, repo: string, workflowName: string, failure?: FakeFailure) {
        const denied = authorize(request, repo, 'write')

        if (denied) {
            return denied
        }

        const workflow = repos[repo]?.workflows[workflowName]

        if (!workflow) {
            return notFound()
        }

        const body = (await request.json()) as {
            ref?: unknown
            inputs?: Record<string, unknown>
            return_run_details?: unknown
        }

        if (options.rejectsRunDetailsKey && 'return_run_details' in body) {
            return json(
                {
                    message: 'Invalid request.\n\n"return_run_details" is not a permitted key.',
                    status: '422'
                },
                422
            )
        }

        if (typeof body.ref !== 'string' || body.ref === '') {
            return json({ message: 'Invalid request.\n\n"ref" wasn\'t supplied.', status: '422' }, 422)
        }

        const inputs = body.inputs ?? {}

        if (Object.keys(inputs).length > 25) {
            return json(
                { message: 'you may only define up to 25 `inputs` for a `workflow_dispatch` event' },
                422
            )
        }

        for (const value of Object.values(inputs)) {
            if (typeof value !== 'string') {
                return json({ message: 'Invalid request. For input values, only strings are allowed.' }, 422)
            }
        }

        const unexpected = workflow.inputs
            ? Object.keys(inputs).filter((key) => !workflow.inputs?.includes(key))
            : []

        if (unexpected.length > 0) {
            return json(
                { message: `Unexpected inputs provided: ${JSON.stringify(unexpected)}`, status: '422' },
                422
            )
        }

        const missing = (workflow.required ?? []).find((key) => !(key in inputs))

        if (missing) {
            return json({ message: `Required input '${missing}' not provided`, status: '422' }, 422)
        }

        const id = nextRunId++
        const stringInputs = inputs as Record<string, string>
        const run: FakeRun = {
            id,
            repo,
            workflow: workflowName,
            ref: body.ref,
            inputs: stringInputs,
            event: 'workflow_dispatch',
            status: 'queued',
            conclusion: null,
            displayTitle: workflow.runName ? workflow.runName(stringInputs) : workflowName,
            createdAt: now(),
            htmlUrl: `${webUrl}/${repo}/actions/runs/${id}`
        }

        runs.push(run)
        counts.dispatch++

        if (failure) {
            return fail(failure)
        }

        if (options.returnRunDetails !== false && body.return_run_details === true) {
            return json({
                workflow_run_id: id,
                run_url: `${url}/repos/${repo}/actions/runs/${id}`,
                html_url: run.htmlUrl
            })
        }

        return new Response(null, { status: 204 })
    }

    function fail(failure: FakeFailure): Response {
        if ('network' in failure) {
            throw new FakeNetworkFailure(failure.network)
        }

        return json(
            failure.body ?? { message: `Simulated ${failure.status}` },
            failure.status,
            failure.headers
        )
    }

    async function handle(request: Request): Promise<Response> {
        const { pathname, searchParams } = new URL(request.url)
        const path = pathname.slice(new URL(url).pathname.replace(/\/$/, '').length)
        const route = (name: FakeRoute) => {
            const failure = failures.get(name)
            failures.delete(name)
            return failure
        }
        const installationMatch = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(path)
        const repositoryMatch = /^\/repos\/([^/]+\/[^/]+)$/.exec(path)
        const tokenMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path)
        const dispatchMatch = /^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path)
        const runsMatch = /^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)\/runs$/.exec(path)
        const runMatch = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(\/cancel)?$/.exec(path)
        const contentsMatch = /^\/repos\/([^/]+\/[^/]+)\/contents\/\.github\/workflows\/([^/]+)$/.exec(path)
        const listMatch = /^\/repos\/([^/]+\/[^/]+)\/(actions\/workflows|branches|tags)$/.exec(path)

        if (request.headers.get('x-github-api-version') !== '2022-11-28') {
            return json({ message: 'Missing or unsupported X-GitHub-Api-Version header' }, 400)
        }

        // The App itself and where it is installed, as Test reads them with the App JWT.
        if ((path === '/app' || path === '/app/installations') && request.method === 'GET') {
            const failure = route(path === '/app' ? 'app' : 'installations')

            if (failure) {
                return fail(failure)
            }

            if (!(await verifyJwt(request))) {
                return json({ message: 'A JSON web token could not be decoded', status: '401' }, 401)
            }

            counts.jwt++

            const installations = [
                ...new Set(Object.values(repos).map((repo) => repo.installationId)),
                ...(options.enterprise ?? [])
            ]

            if (path === '/app') {
                return json({
                    id: 1,
                    slug: 'grant-fake',
                    name: 'Grant (fake)',
                    client_id: clientId,
                    permissions: asked
                })
            }

            const page = paged(request, installations)

            return json(
                page.items.map((id) => ({
                    id,
                    account: { login: `account-${id}` },
                    target_type: options.enterprise?.includes(id) ? 'Enterprise' : 'Organization',
                    permissions: grantedTo(id),
                    suspended_at: options.suspended?.includes(id) ? '2026-01-01T00:00:00Z' : null
                })),
                200,
                page.headers
            )
        }

        if (installationMatch && request.method === 'GET') {
            const failure = route('installation')

            if (failure) {
                return fail(failure)
            }

            if (!(await verifyJwt(request))) {
                return json({ message: 'A JSON web token could not be decoded', status: '401' }, 401)
            }

            counts.jwt++
            counts.installation++
            const repo = repos[installationMatch[1] as string]

            return repo ? json({ id: repo.installationId, app_slug: 'grant-fake' }) : notFound()
        }

        if (repositoryMatch && request.method === 'GET') {
            const failure = route('repository')

            if (failure) {
                return fail(failure)
            }

            const name = repositoryMatch[1] as string
            const denied = authorize(request, name, 'read', 'metadata')

            return denied ?? json({ full_name: name, default_branch: repos[name]?.defaultBranch ?? 'main' })
        }

        if (tokenMatch && request.method === 'POST') {
            const failure = route('token')

            if (failure) {
                return fail(failure)
            }

            if (!(await verifyJwt(request))) {
                return json({ message: 'A JSON web token could not be decoded', status: '401' }, 401)
            }

            counts.jwt++
            counts.token++
            const installationId = Number(tokenMatch[1])

            if (options.suspended?.includes(installationId)) {
                return json({ message: 'This installation has been suspended', status: '403' }, 403)
            }

            const body = (await request.json()) as {
                repositories?: string[]
                permissions?: Record<string, string>
            }
            const granted = grantedTo(installationId)
            const level = (name: string) => PERMISSION_LEVEL[name as keyof typeof PERMISSION_LEVEL] ?? 0
            const beyond = Object.entries(body.permissions ?? {}).some(
                ([name, wanted]) => level(granted[name] ?? '') < level(wanted)
            )

            if (beyond) {
                return json(
                    {
                        message: 'The permissions requested are not granted to this installation.',
                        status: '422'
                    },
                    422
                )
            }

            const token = `ghs_fake${String(nextToken++).padStart(32, '0')}`
            const expiresAt = now().getTime() + 3600_000

            tokens.set(token, {
                installationId,
                ...(body.repositories && { repositories: body.repositories }),
                permissions: body.permissions ?? { ...granted },
                expiresAt
            })

            return json(
                { token, expires_at: new Date(expiresAt).toISOString(), permissions: body.permissions },
                201
            )
        }

        if (path === '/installation/repositories' && request.method === 'GET') {
            return installationRepositories(request, route('installationRepositories'))
        }

        if (listMatch && request.method === 'GET') {
            const [, repo = '', list = ''] = listMatch
            const what = list === 'actions/workflows' ? 'workflows' : (list as 'branches' | 'tags')

            return repositoryList(request, repo, what, route(what))
        }

        if (contentsMatch && request.method === 'GET') {
            const [, repo = '', file = ''] = contentsMatch

            return contents(request, repo, decodeURIComponent(file), route('contents'))
        }

        if (dispatchMatch && request.method === 'POST') {
            const failure = route('dispatch')

            if (failure && !failure.afterAccept) {
                return fail(failure)
            }

            return dispatch(
                request,
                dispatchMatch[1] as string,
                decodeURIComponent(dispatchMatch[2] as string),
                failure
            )
        }

        if (runsMatch && request.method === 'GET') {
            const failure = route('runs')

            if (failure) {
                return fail(failure)
            }

            const repo = runsMatch[1] as string
            const denied = authorize(request, repo, 'read')

            if (denied) {
                return denied
            }

            const workflow = decodeURIComponent(runsMatch[2] as string)
            const created = searchParams.get('created')
            // GitHub's date filter: `>=from`, or `from..to` with both ends in.
            const [from, to] = created?.startsWith('>=') ? [created.slice(2)] : (created?.split('..') ?? [])
            const since = from ? Date.parse(from) : Number.NEGATIVE_INFINITY
            const until = to ? Date.parse(to) : Number.POSITIVE_INFINITY
            const event = searchParams.get('event')
            const branch = searchParams.get('branch')
            const perPage = Math.min(100, Number(searchParams.get('per_page') ?? 30))
            const page = Number(searchParams.get('page') ?? 1)
            const matching = runs
                .filter(
                    (run) =>
                        run.repo === repo &&
                        run.workflow === workflow &&
                        (!event || run.event === event) &&
                        (!branch || run.ref === branch) &&
                        run.createdAt.getTime() >= since &&
                        run.createdAt.getTime() <= until
                )
                .reverse()
            const found = matching.slice((page - 1) * perPage, page * perPage)

            counts.runsPages++
            return json({ total_count: matching.length, workflow_runs: found.map(runJson) })
        }

        if (runMatch) {
            const cancel = Boolean(runMatch[3])

            if (cancel ? request.method !== 'POST' : request.method !== 'GET') {
                return notFound()
            }

            const failure = route(cancel ? 'cancel' : 'run')

            if (failure) {
                return fail(failure)
            }

            const repo = runMatch[1] as string
            const denied = authorize(request, repo, cancel ? 'write' : 'read')

            if (denied) {
                return denied
            }

            const run = runs.find(
                (candidate) => candidate.repo === repo && candidate.id === Number(runMatch[2])
            )

            if (!run) {
                return notFound()
            }

            if (!cancel) {
                return json(runJson(run))
            }

            if (run.status === 'completed') {
                return json(
                    { message: 'Cannot cancel a workflow run that is completed.', status: '409' },
                    409
                )
            }

            run.status = 'completed'
            run.conclusion = 'cancelled'

            return json({}, 202)
        }

        return notFound()
    }

    return {
        url,
        clientId,
        privateKeyPem: toPem('PRIVATE KEY', pkcs8),
        privateKeyPkcs1Pem: toPem('RSA PRIVATE KEY', pkcs8ToPkcs1(pkcs8)),
        runs,
        counts,
        fetch: handle,
        failNext(route, failure) {
            failures.set(route, failure)
        },
        updateRun(id, change) {
            const run = runs.find((candidate) => candidate.id === id)

            if (!run) {
                throw new Error(`fake GitHub has no run ${id}`)
            }

            Object.assign(run, change)
            return run
        },
        async webhook(event, payload, secret, deliveryId = crypto.randomUUID()) {
            const body = JSON.stringify(payload)
            const signature = toHex(await hmacSha256(secret, body))

            return new Request('https://grant.example.com/hooks/fake', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-github-event': event,
                    'x-github-delivery': deliveryId,
                    'x-hub-signature-256': `sha256=${signature}`,
                    'user-agent': 'GitHub-Hookshot/fake'
                },
                body
            })
        },
        workflowRunPayload(run, action) {
            return {
                action,
                workflow_run: runJson(run),
                repository: { full_name: run.repo },
                installation: { id: repos[run.repo]?.installationId }
            }
        }
    }
}

/** Decodes a JWT's claims without verifying it, for assertions. */
export function decodeJwtClaims(token: string): Record<string, unknown> {
    return JSON.parse(new TextDecoder().decode(base64UrlDecode(token.split('.')[1] ?? ''))) as Record<
        string,
        unknown
    >
}
