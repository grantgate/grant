// SPDX-License-Identifier: Apache-2.0
// A document as publishing stores it, and so as the next draft opens: parsed, with every default written
// into it (03 §6). Imported by tests only.

import { parseConfig } from '@grantgate/config-model'

export function asPublished(document: unknown) {
    const { config, issues } = parseConfig(document)
    if (!config) throw new Error(`Not publishable: ${JSON.stringify(issues)}`)

    return JSON.parse(JSON.stringify(config))
}
