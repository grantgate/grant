// SPDX-License-Identifier: Apache-2.0
// What an imported configuration would do, shown before anyone binds or creates it (04 §17.2 step 5, 13 §5.5):
// every executor and where it reaches, who may press each button, buttons that go to a protected environment
// without confirmation, dangerous buttons, and rules that hide buttons. An import is untrusted input (13 §1).

import type { ExecutorKind, ProjectConfig } from '@grantgate/config-model'

export interface ImportRisks {
    /** Each button and what it runs. `target` names where it reaches, as far as the document says. */
    executors: Array<{
        action: string
        label: string
        kind: ExecutorKind
        target: string | null
        environments: string[]
        danger: boolean
    }>
    /**
     * Hosts Grant would call for it: `http.request` buttons, environment health checks, remote input options
     * and webhook channels. One written as a template is shown as written.
     */
    hosts: string[]
    /** Who may press each button: project roles, people and groups. */
    runners: Array<{ action: string; roles: string[]; users: string[]; groups: string[] }>
    /** Buttons that run in a protected environment with confirmation turned off. */
    unconfirmed: Array<{ action: string; environment: string }>
    /** Rules that hide buttons, which can keep a button from those who would expect it. */
    hidingRules: Array<{ rule: string; hides: string[] }>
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
        case 'http.request': {
            const url = text(config.url)

            return url ? `${text(config.method) ?? 'POST'} ${url}` : null
        }
        default:
            return null
    }
}

/** The WHATWG URL parser of every runtime Grant runs on (Node, Workers, browsers); core's lib is plain ES. */
const WhatwgUrl = (globalThis as unknown as { URL: new (input: string) => { host: string } }).URL

/**
 * The host a URL reaches, as the request would: user info (`trusted.example@other.example`) and backslashes
 * read the way the fetch reads them. A URL whose host is a template, or that does not parse, is shown as
 * written, so nobody takes it for a host.
 */
export function hostOf(url: string) {
    try {
        const { host } = new WhatwgUrl(url)

        return host === '' || /[%{}]/.test(host) ? url : host
    } catch {
        return url
    }
}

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

    for (const action of config.actions) {
        if (action.executor.kind === 'http.request') {
            call(action.executor.config.url)
        }

        for (const input of action.inputs) {
            call(input.options?.remote?.url)
        }
    }

    for (const channel of config.channels) {
        if (channel.kind === 'webhook') {
            call(channel.target)
        }
    }

    return {
        executors: config.actions.map((action) => ({
            action: action.id,
            label: action.label,
            kind: action.executor.kind,
            target: targetOf(action.executor.kind, action.executor.config),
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
        unconfirmed: config.actions.flatMap((action) =>
            action.guards.confirm === 'none'
                ? action.availability.environments
                      .filter((environment) => protectedEnvironments.has(environment))
                      .map((environment) => ({ action: action.id, environment }))
                : []
        ),
        hidingRules: config.rules
            .filter((rule) => rule.then.hide.length > 0)
            .map((rule) => ({ rule: rule.id, hides: [...rule.then.hide] }))
    }
}
