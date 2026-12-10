// SPDX-License-Identifier: Apache-2.0
// Text Postgres cannot take: `jsonb` cannot hold it, and a text parameter with U+0000 is refused outright.
// SQLite takes both, so whatever reaches a query with it is refused first, and both dialects answer alike.

/** U+0000, or half of a surrogate pair. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: U+0000 is what it looks for
export const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
