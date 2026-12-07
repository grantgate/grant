// SPDX-License-Identifier: Apache-2.0
// Card Block Model shared by every notifier (.plan/08).

export const BLOCK_KINDS = [
    'header',
    'text',
    'facts',
    'collapsible',
    'list',
    'divider',
    'image',
    'context',
    'actions',
    'links'
] as const
export type BlockKind = (typeof BLOCK_KINDS)[number]

/** Lowest common denominator across chat platforms (08, D-08.12, D-08.14). */
export const CARD_LIMITS = {
    headerChars: 150,
    textChars: 2000,
    facts: 10,
    interactiveButtons: 5,
    buttonLabelChars: 30,
    blocksPerTemplate: 30
} as const
