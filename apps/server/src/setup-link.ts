// SPDX-License-Identifier: Apache-2.0
// How an operator learns the first-run setup link (12 §3.1, D-12.24). The token grants instance admin, so it
// never goes into a structured log line, where aggregators keep it and redaction cannot reach it: a token
// Grant generated is written once to standard output as a plain line, and a preset one (GRANT_SETUP_TOKEN)
// is not printed at all, since the operator already has it. The log line that points to it is a warning,
// so it shows at every log level an operator would run with.

import type { StartSetupResult } from '@grantgate/core'

export interface SetupLinkOutput {
    warn(fields: Record<string, unknown>, message: string): void
    /** Standard output, outside the log. */
    write(text: string): void
}

export function announceSetup(
    started: StartSetupResult,
    { baseUrl, preset }: { baseUrl: string; preset: boolean },
    out: SetupLinkOutput
) {
    if (started.state !== 'pending') {
        return
    }

    const url = new URL('/setup', baseUrl).href
    const expiresAt = started.expiresAt.toISOString()

    if (preset) {
        out.warn(
            { expiresAt },
            `Grant is not set up yet. Open ${url}#token= followed by the GRANT_SETUP_TOKEN value to create the first organization.`
        )
        return
    }

    // The fragment never reaches a server or proxy log.
    out.write(
        `\nGrant is not set up yet. To become its admin and create the first organization, open this link before ${expiresAt}:\n\n    ${url}#token=${started.token}\n\nAnyone with this link can take over this instance until then: do not share it.\n\n`
    )
    out.warn(
        { expiresAt },
        'Grant is not set up yet: the one-time setup link is printed on standard output, outside the log.'
    )
}
