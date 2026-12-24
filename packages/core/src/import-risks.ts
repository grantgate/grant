// SPDX-License-Identifier: Apache-2.0
// What an imported configuration would do, shown before anyone binds or creates it (04 §17.2 step 5, 13 §5.5):
// every executor and where it reaches, who may press each button, buttons that go to a protected environment
// without confirmation, dangerous buttons, and rules that hide buttons. An import is untrusted input (13 §1).

import {
    type ExecutorKind,
    type ProjectConfig,
    postsToWebhook,
    REPO_EXECUTORS,
    targetIsSecretName
} from '@grantgate/config-model'

export interface ImportRisks {
    /** Each button and what it runs. `target` names where it reaches, as far as the document says. */
    executors: Array<{
        action: string
        label: string
        kind: ExecutorKind
        target: string | null
        /**
         * The repository a workflow action dispatches to, as written (a `${NAME}` before import binds it):
         * the one part of `target` a placeholder can stand in, so a page may show it as it will be bound.
         */
        repo: string | null
        environments: string[]
        danger: boolean
    }>
    /**
     * Hosts written in the document that Grant would call: environment health checks, and webhook channels
     * whose URL is their target rather than kept in a secret. One whose host the text does not settle is
     * shown as written. Webhook channels whose URL is in a secret are in `webhooks`. `http.request` buttons
     * and remote input options (`remoteOptions`) go to their connection's host.
     */
    hosts: string[]
    /** Who may press each button: project roles, people and groups. */
    runners: Array<{ action: string; roles: string[]; users: string[]; groups: string[] }>
    /**
     * Who may approve: a button's own approvers (`guards.approve`) and an environment's
     * (`policies.approvals.approvers`). Absent ones fall back to who may run, or publish, as 12 §17 says.
     */
    approvers: Array<{
        scope: 'action' | 'environment'
        id: string
        roles: string[]
        users: string[]
        groups: string[]
    }>
    /** Buttons that run in a protected environment with confirmation turned off. */
    unconfirmed: Array<{ action: string; environment: string }>
    /** Rules that hide buttons, which can keep a button from those who would expect it. */
    hidingRules: Array<{ rule: string; hides: string[] }>
    /** Channels that post to a URL kept in a secret (03 §10.2): where they post is the secret's to say. */
    webhooks: Array<{ channel: string; secret: string }>
    /**
     * Inputs whose options Grant loads from a path on a connection's host (TPL-131: the URL is a path, the
     * host is the connection's). Without a connection, the path stays as written.
     */
    remoteOptions: Array<{ action: string; input: string; connection: string | null; path: string }>
}

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null)

/** Where an executor reaches, from the fields its kind is known by; null when the document does not say. */
function targetOf(kind: ExecutorKind, config: Record<string, unknown>): string | null {
    switch (kind) {
        case 'github.workflow_dispatch':
        case 'gitea.workflow_dispatch': {
            const workflow = text(config.workflow)
            const repo = text(config.repo)

            return workflow ? `workflow ${workflow}${repo ? ` in ${repo}` : ''}` : null
        }
        // The host is that of the connection picked at import, which the document does not say.
        case 'http.request': {
            const method = text(config.method) ?? 'POST'
            const path = text(config.path)

            return path
                ? `${method} ${path} on the connection’s host`
                : `${method} to the connection’s base URL`
        }
        default:
            return null
    }
}

/** The WHATWG URL parser of every runtime Grant runs on (Node, Workers, browsers); core's lib is plain ES. */
const WhatwgUrl = (
    globalThis as unknown as {
        URL: new (input: string) => { host: string; username: string; password: string }
    }
).URL

/**
 * The host a URL reaches, as the request would read it (backslashes too). A URL is shown as written when
 * where it goes is not settled by the text: a template anywhere before its path, or user info (`a@b`),
 * which a template filled at run time can turn into the host (`https://{{ x }}@trusted.example` with `x`
 * set to `evil.example/`). One that does not parse is shown as written too.
 */
export function hostOf(url: string) {
    // `{` and `}` may stand in a host, so a template there can parse: what is before the path decides.
    const authority = /^[a-z][a-z0-9+.-]*:[/\\]{2}([^/?#\\]*)/i.exec(url)?.[1] ?? ''

    if (/[{}]/.test(authority)) {
        return url
    }

    try {
        const parsed = new WhatwgUrl(url)

        return parsed.host === '' || parsed.username !== '' || parsed.password !== '' ? url : parsed.host
    } catch {
        return url
    }
}

const principalsOf = (principals: {
    roles: readonly string[]
    users: readonly string[]
    groups: readonly string[]
}) => ({
    roles: [...principals.roles],
    users: [...principals.users],
    groups: [...principals.groups]
})

export function importRisks(config: ProjectConfig): ImportRisks {
    const protectedEnvironments = new Set(
        config.environments
            .filter((environment) => environment.protected)
            .map((environment) => environment.id)
    )
    const hosts = new Set<string>()

    const call = (url: unknown) => {
        const written = text(url)

        if (written) {
            hosts.add(hostOf(written))
        }
    }

    for (const environment of config.environments) {
        if (environment.health.kind === 'http') {
            call(environment.health.url)
        }
    }

    for (const channel of config.channels) {
        if (postsToWebhook(channel) && !targetIsSecretName(channel)) {
            call(channel.target)
        }
    }

    return {
        executors: config.actions.map((action) => ({
            action: action.id,
            label: action.label,
            kind: action.executor.kind,
            target: targetOf(action.executor.kind, action.executor.config),
            repo: REPO_EXECUTORS.includes(action.executor.kind)
                ? text((action.executor.config as Record<string, unknown>).repo)
                : null,
            environments: action.availability.environments,
            danger: action.style === 'danger'
        })),
        hosts: [...hosts],
        runners: config.actions.map((action) => ({
            action: action.id,
            roles: [...action.guards.run.roles],
            users: [...action.guards.run.users],
            groups: [...action.guards.run.groups]
        })),
        approvers: [
            ...config.actions.flatMap((action) =>
                action.guards.approve
                    ? [{ scope: 'action' as const, id: action.id, ...principalsOf(action.guards.approve) }]
                    : []
            ),
            ...config.environments.flatMap((environment) =>
                environment.policies.approvals.approvers
                    ? [
                          {
                              scope: 'environment' as const,
                              id: environment.id,
                              ...principalsOf(environment.policies.approvals.approvers)
                          }
                      ]
                    : []
            )
        ],
        unconfirmed: config.actions.flatMap((action) =>
            action.guards.confirm === 'none'
                ? action.availability.environments
                      .filter((environment) => protectedEnvironments.has(environment))
                      .map((environment) => ({ action: action.id, environment }))
                : []
        ),
        remoteOptions: config.actions.flatMap((action) =>
            action.inputs.flatMap((input) => {
                const remote = input.options?.remote

                return remote
                    ? [
                          {
                              action: action.id,
                              input: input.key,
                              connection: remote.connection ?? null,
                              path: remote.url
                          }
                      ]
                    : []
            })
        ),
        webhooks: config.channels
            // An email channel's target is its addresses in any mode: no secret to name.
            .filter(targetIsSecretName)
            .map((channel) => ({ channel: channel.id, secret: channel.target })),
        hidingRules: config.rules
            .filter((rule) => rule.then.hide.length > 0)
            .map((rule) => ({ rule: rule.id, hides: [...rule.then.hide] }))
    }
}
