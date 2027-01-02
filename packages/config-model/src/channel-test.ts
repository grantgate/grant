// SPDX-License-Identifier: Apache-2.0
// Where a test card may go (04 §13.1). The server refuses by this, and the Channels page says so before a
// press, so it reads a document as loosely as a page holds one.

const field = (value: unknown, name: string) =>
    value && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined

const list = (document: unknown, name: string) => {
    const found = field(document, name)

    return Array.isArray(found) ? found : []
}

/** By what connection a channel posts, and to what chat. */
function place(document: unknown, channelId: unknown) {
    const channel = list(document, 'channels').find((each) => field(each, 'id') === channelId)
    if (channel === undefined) return undefined
    const mode = field(channel, 'mode') ?? 'app'

    return JSON.stringify([
        field(channel, 'connection'),
        field(channel, 'kind'),
        mode,
        field(channel, 'target')
    ])
}

/**
 * How a channel of `tested` stands for a test card, beside what is published. `open`: neither protects an
 * environment. `as_published`: one does, and the channel posts where the published one has it post.
 * `publish_first`: one does, and it does not, or was never published.
 */
export function channelTestStanding(
    tested: unknown,
    published: unknown,
    channelId: unknown
): 'open' | 'as_published' | 'publish_first' {
    const guarded = [tested, published].some((document) =>
        list(document, 'environments').some((environment) => field(environment, 'protected') === true)
    )
    if (!guarded) return 'open'
    const before = place(published, channelId)

    return before !== undefined && before === place(tested, channelId) ? 'as_published' : 'publish_first'
}
