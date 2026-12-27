// SPDX-License-Identifier: Apache-2.0
// The settings of a `github.workflow_dispatch` action, declared for a form (.plan/11 §17.4). What a config
// must hold is for `validateWorkflowDispatch` to say.

import type { ExecutorSetting } from '@grantgate/connector-sdk'
import { GRANT_CONTEXT_INPUT } from './limits.ts'

export const WORKFLOW_DISPATCH_SETTINGS: readonly ExecutorSetting[] = [
    {
        key: 'repo',
        label: 'Repository',
        help: 'The repository whose workflow is started, as owner/name; left out, that of the project’s first GitHub source. The GitHub App must be installed on it.',
        type: 'text',
        required: true,
        fromSource: { kind: 'github', field: 'repo' },
        template: true,
        example: 'acme/web',
        lookup: { resource: 'repos' }
    },
    {
        key: 'workflow',
        label: 'Workflow',
        help: 'The file in .github/workflows to start, such as deploy.yml. It needs an on: workflow_dispatch trigger.',
        type: 'text',
        required: true,
        template: true,
        example: 'deploy.yml',
        lookup: { resource: 'workflows', params: { repo: 'repo' } }
    },
    {
        key: 'ref',
        label: 'Branch',
        help: 'The branch the workflow runs on; left out, the default branch written on the project’s source for that repository, or else the repository’s own. Use a branch, not a tag, so that older releases can still be deployed after the workflow changes.',
        type: 'text',
        fromSource: { kind: 'github', field: 'defaultBranch', matching: 'repo' },
        template: true,
        example: 'main',
        lookup: { resource: 'branches', params: { repo: 'repo' } }
    },
    {
        key: 'includeGrantContext',
        label: `Send ${GRANT_CONTEXT_INPUT}`,
        help: `Sends the ${GRANT_CONTEXT_INPUT} input, which the workflow has to declare. The callback result mode needs it.`,
        type: 'boolean',
        default: true
    }
]
