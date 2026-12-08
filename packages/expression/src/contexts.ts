// SPDX-License-Identifier: Apache-2.0
// Which namespaces each evaluation context may read (.plan/07 §5). Rules and visibility never see
// `actor`, `inputs` or `run`: a card in chat looks the same to everyone (D-07.3).

export const NAMESPACES = [
    'release',
    'project',
    'environment',
    'action',
    'inputs',
    'actor',
    'run',
    'event',
    'now',
    'secrets',
    'issue',
    // Card-only, computed for display (.plan/08 §6.2–§6.3, D-08.2).
    'recommendations',
    'approval',
    'result',
    'freeze',
    'item'
] as const
export type Namespace = (typeof NAMESPACES)[number]

export const CONTEXTS = {
    'rule.when': ['release', 'project', 'environment', 'now'],
    'rule.reason': ['release', 'project', 'environment'],
    'action.visibleWhen': ['release', 'project', 'environment', 'action', 'now'],
    'input.default': ['release', 'project', 'environment', 'action', 'actor', 'now'],
    'input.visibleWhen': ['release', 'project', 'environment', 'action', 'actor', 'now', 'inputs'],
    'input.remoteUrl': ['release', 'project', 'environment', 'action', 'actor', 'inputs'],
    'executor.config': [
        'release',
        'project',
        'environment',
        'action',
        'inputs',
        'actor',
        'run',
        'now',
        'secrets'
    ],
    mapping: ['release', 'project', 'environment', 'action', 'inputs', 'actor', 'run', 'now'],
    result: ['release', 'project', 'environment', 'action', 'inputs', 'actor', 'run', 'now'],
    'routing.when': ['event', 'project', 'now'],
    card: [
        'event',
        'release',
        'project',
        'environment',
        'action',
        'run',
        'actor',
        'now',
        'recommendations',
        'approval',
        'result',
        'freeze',
        'item'
    ],
    'field.default': ['release'],
    'issue.url': ['project', 'issue']
} as const satisfies Record<string, readonly Namespace[]>

export type ContextId = keyof typeof CONTEXTS

/** Contexts whose missing template values are errors rather than blanks (D-07.8). */
export const STRICT_CONTEXTS: readonly ContextId[] = ['executor.config', 'mapping']

export const allows = (context: ContextId, namespace: string): namespace is Namespace =>
    (CONTEXTS[context] as readonly string[]).includes(namespace)

export const isNamespace = (name: string): name is Namespace =>
    (NAMESPACES as readonly string[]).includes(name)
