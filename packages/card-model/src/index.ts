// SPDX-License-Identifier: Apache-2.0
// Card Block Model shared by every notifier (.plan/08): templates, rendering to a platform-neutral card,
// validation, and the Google Chat and Slack renderers.

export { type Decidable, decisionButtons } from './decision-buttons.ts'
export { DEFAULT_CARDS, defaultCards, howToApprove, isHowToApprove } from './defaults.ts'
export { fitToBudget } from './fit.ts'
export { type ChatStrings, defaultRunTitle, STATUS_ICONS, strings } from './i18n.ts'
export { buttonLabels } from './labels.ts'
export {
    cardHash,
    chatAnswerText,
    chatHtml,
    chatPlainText,
    escapeChatHtml,
    GOOGLE_CHAT_LIMITS,
    type GoogleChatMessage,
    type GoogleChatOptions,
    renderGoogleChat
} from './platforms/google-chat.ts'
export {
    escapeSlack,
    mrkdwn,
    renderSlack,
    SLACK_LIMITS,
    type SlackMessage,
    type SlackOptions
} from './platforms/slack.ts'
export {
    type Approval,
    type Author,
    CARD_LIMITS,
    type CardInput,
    type Change,
    type PullRequest,
    renderCard,
    VALUE_LIMITS
} from './render.ts'
export { type TestCardInput, testCard } from './test-card.ts'
export { elide, graphemeLength, plainText, richText, sanitizeValue, truncate } from './text.ts'
export * from './types.ts'
export {
    type CardReferences,
    CHILD_KINDS,
    LINK_KINDS,
    LIST_SOURCES,
    OPS_BY_EVENT,
    validateCardTemplate
} from './validate.ts'
