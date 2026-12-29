// SPDX-License-Identifier: Apache-2.0
// Every text a `?` of the dashboard opens (14 §8.3), by the dot path of what it is about. help-texts.test.ts
// holds each to a text in both languages, and each text to one of these or a link from one.

export const HELP_TOPICS = ['environments'] as const

export type HelpTopic = (typeof HELP_TOPICS)[number]
