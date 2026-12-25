// SPDX-License-Identifier: Apache-2.0
// What the older release route maps (.plan/15 §7.2), as it is stored and as an owner saves it: each
// repository's project, and the field of each release type that takes the artifact. The secret's name is
// fixed; it is here because the written setting has it.

import { z } from 'zod'
import { LEGACY_SECRET_NAME } from './legacy-release-routes.ts'

export const legacyReleaseSetting = z.strictObject({
    secretName: z.literal(LEGACY_SECRET_NAME),
    repositories: z.record(
        z.string().min(1).max(200),
        z.strictObject({
            project: z.string().min(1).max(100),
            artifactField: z.record(z.string().max(100), z.string().max(100))
        })
    )
})

export type LegacyReleaseSetting = z.infer<typeof legacyReleaseSetting>
