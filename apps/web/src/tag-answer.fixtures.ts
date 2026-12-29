// SPDX-License-Identifier: Apache-2.0
// Test support: what the tag tester's route answers of a tag, made with what announcing asks (core).
import type { ReleaseType } from '@grantgate/config-model'
import { type matchTag, matchTagByType } from '@grantgate/core'
import type { TestedTag } from './api.ts'

type Match = ReturnType<typeof matchTag>

const refusalOf = (match: Match) =>
    match.ok ? null : { code: match.error.code, message: match.error.message }
const versionOf = (match: Match) => (match.ok ? match.version : null)

/** A type named is one made by hand, as the form does it. */
export async function coreAnswer(
    releaseTypes: readonly ReleaseType[],
    tag: string,
    typeId?: string
): Promise<TestedTag> {
    const source = { kind: typeId === undefined ? 'api' : 'manual' } as const
    const { taken, each } = await matchTagByType({ releaseTypes, source, tag, typeId }, async () => {})

    return {
        tag,
        type: taken.ok ? taken.type.id : null,
        version: versionOf(taken),
        refusal: refusalOf(taken),
        types: each.map(({ id, match }) => ({
            type: id,
            version: versionOf(match),
            refusal: refusalOf(match)
        }))
    }
}
