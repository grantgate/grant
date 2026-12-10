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
    /** Hosts that `http.request` buttons call; one written as a template is shown as written. */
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

/** The host of an `https://` URL, or the URL as written when its host is not plain text (a template). */
function hostOf(url: string) {
    const host = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1]

    return host && !/[{}\s]/.test(host) ? host.toLowerCase() : url
}

export function importRisks(config: ProjectConfig): ImportRisks {
    const protectedEnvironments = new Set(
        config.environments
            .filter((environment) => environment.protected)
            .map((environment) => environment.id)
    )
    const hosts = new Set<string>()

    for (const action of config.actions) {
        const url = text(action.executor.config.url)

        if (action.executor.kind === 'http.request' && url) {
            hosts.add(hostOf(url))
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
