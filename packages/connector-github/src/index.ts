// SPDX-License-Identifier: Apache-2.0
// GitHub connector (.plan/11 §17).

import { type ConnectorModule, SDK_VERSION } from '@grantgate/connector-sdk'
import { workflowDispatchExecutor } from './executor.ts'
import { githubInbound } from './inbound.ts'

export { parseConnectionConfig } from './client.ts'
export { validateWorkflowDispatch } from './executor.ts'
export { GRANT_CONTEXT_INPUT, MAX_INPUT_BYTES, MAX_INPUTS } from './limits.ts'
export { snippet } from './snippet.ts'
export { mapWorkflowRun } from './status.ts'

export const github: ConnectorModule = {
    manifest: {
        id: 'github',
        version: '0.0.0',
        displayName: 'GitHub',
        capabilities: ['scm', 'executor', 'inbound', 'release_source'],
        sdkVersion: SDK_VERSION,
        executors: [
            {
                kind: 'github.workflow_dispatch',
                displayName: 'GitHub Actions workflow',
                description: 'Starts a workflow_dispatch workflow and follows its run.',
                mapping: { target: 'inputs', valueType: 'string', maxKeys: 25, secretsAllowed: 'none' },
                resultModes: ['provider_status', 'callback', 'manual', 'fire_and_forget'],
                defaultResultMode: 'provider_status',
                supportsCancel: true,
                supportsStatus: true,
                correlation: 'run_details',
                snippet: true
            }
        ]
    },
    create: (ctx) => ({
        executors: { 'github.workflow_dispatch': workflowDispatchExecutor(ctx) },
        inbound: githubInbound(ctx)
    })
}

export const manifest = github.manifest
