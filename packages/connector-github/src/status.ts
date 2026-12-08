// SPDX-License-Identifier: Apache-2.0
// GitHub workflow run → StatusReport (.plan/11 §17.4, D-11.6).

import type { StatusReport } from '@grantgate/connector-sdk'

export interface WorkflowRunJson {
    id: number
    status: string | null
    conclusion: string | null
    html_url?: string
    updated_at?: string
}

const FAILED_NOTES: Record<string, string> = {
    timed_out: 'GitHub timed out the run.',
    startup_failure: 'The workflow failed to start. Check the workflow file for errors.',
    action_required: 'The run needs approval in GitHub before it can continue.',
    stale: 'GitHub marked the run as stale.'
}

export function mapWorkflowRun(run: WorkflowRunJson): StatusReport {
    const providerStatus = run.conclusion ? `${run.status}/${run.conclusion}` : `${run.status}`
    const base = { providerStatus, ...(run.html_url && { url: run.html_url }) }

    if (run.status !== 'completed') {
        return run.status === 'waiting'
            ? { ...base, status: 'running', note: 'Waiting on a GitHub environment protection rule.' }
            : { ...base, status: 'running' }
    }

    const finishedAt = run.updated_at ? new Date(run.updated_at) : undefined
    const finished = { ...base, ...(finishedAt && { finishedAt }) }

    switch (run.conclusion) {
        case 'success':
        case 'neutral':
            return { ...finished, status: 'succeeded' }
        case 'cancelled':
        case 'skipped':
            return { ...finished, status: 'cancelled' }
        default: {
            const note = FAILED_NOTES[run.conclusion ?? '']

            return { ...finished, status: 'failed', ...(note && { note }) }
        }
    }
}
