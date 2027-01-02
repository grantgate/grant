// SPDX-License-Identifier: Apache-2.0
// Project config document: schema, validation, diff and migrations (.plan/03).

export {
    CALVER_ROLES,
    type CalverFormat,
    type CalverPart,
    type CalverRole,
    type CalverToken,
    parseCalverFormat
} from './calver.ts'
export { canonicalJson, documentHash } from './canonical.ts'
export { channelTestStanding } from './channel-test.ts'
export {
    type ConnectionLimits,
    type ConnectionRefusal,
    type ConnectionUse,
    connectionLimitIssues,
    connectionRefusal,
    connectionUses,
    type ProjectInQuestion
} from './connection-limits.ts'
export {
    isSentKind,
    narrowedFields,
    type SentKind,
    takesSent,
    unsentFields,
    type WrittenSource
} from './detection.ts'
export {
    ApplyError,
    applyChanges,
    type Change,
    type Conflict,
    type DiffSegment,
    diffConfig,
    formatPointer,
    mergeConfig
} from './diff.ts'
export * from './enums.ts'
export {
    type Binding,
    type BindOptions,
    type BoundExport,
    bindExport,
    EXPORT_KINDS,
    EXPORT_LIMITS,
    EXPORT_VERSION,
    type ExportEnvelope,
    exportEnvelopeSchema,
    findPlaceholders,
    holdsSecretDefault,
    isNewerVersion,
    type PlaceholderDeclaration,
    type PlaceholderSlot,
    type PlaceholderUse,
    placeholderSchema,
    placeholderSlot,
    REPO_EXECUTORS,
    type ReadExport,
    readExport,
    TEMPLATE_ID,
    targetIsSecretName,
    valuePlaceholderFault,
    valuePlaceholderProblem
} from './export.ts'
export {
    addressesIn,
    type BuiltExport,
    buildExport,
    type ExportChoices,
    type ExportOptions,
    holdsAddress,
    mentionsOf
} from './export-build.ts'
export { freezeDateBounds } from './freeze-date-bounds.ts'
export { type FreezeSpan, recurringFreezeSpans } from './freeze-spans.ts'
export {
    actionPlaces,
    approverList,
    confirmationAsked,
    DEFAULT_GUARDRAILS,
    needsStepUp,
    preventsSelfApproval,
    ruleApplies,
    runApprovalRequirement,
    runApproverPrincipals
} from './guard-rules.ts'
export {
    type ConfigIssue,
    configIssue,
    formatPath,
    headerNameHider,
    identityOf,
    type Segment,
    type Severity,
    type Written
} from './issues.ts'
export { cloneJson, jsonByteLength, type WalkStep, walkJson } from './json.ts'
export {
    PROJECT_CONFIG_SCHEMA_ID,
    projectConfigJsonSchema,
    projectConfigJsonSchemaText,
    schemaWords
} from './json-schema.ts'
export { localCalendar } from './local-calendar.ts'
export { type WallTimeInstants, wallTimesIn } from './local-wall-time.ts'
export { createMigrator, MIGRATIONS, type Migrated, type MigrationStep, migrate } from './migrate.ts'
export { offeredNames } from './offered-names.ts'
export { ENVIRONMENT_COLORS, type ParseResult, parseConfig } from './parse.ts'
export {
    BUSINESS_HOURS_END,
    BUSINESS_HOURS_START,
    type CronMinute,
    compileCron,
    FORBIDDEN_KEYS,
    GRANT_CONTEXT,
    inputKey,
    isCron,
    isTimeZone,
    label,
    PLACEHOLDER,
    parseDuration,
    RESERVED_SLUGS,
    rfc3339,
    slug,
    userRef,
    VAR_NAME
} from './primitives.ts'
export {
    type ChangeSummary,
    type Projections,
    projectConfig,
    protectedScope,
    resultModeOf,
    summarizeChanges
} from './projections.ts'
export { redactSecrets } from './redact.ts'
export {
    EXECUTOR_CAPABILITIES,
    type Guardrails,
    type OrgConnection,
    type ReferenceContext,
    validateReferences
} from './references.ts'
export {
    deploymentNames,
    FIELD_VALUE_TYPES,
    NAMESPACE_TYPES,
    RESULT_NAMES,
    RUN_INPUT_NAMES,
    RUN_INPUT_TYPES,
    RUN_NAMES,
    type RunName,
    UNRECORDED_RELEASE_FACTS,
    type ValueType
} from './run-names.ts'
export {
    type Action,
    type Channel,
    type Environment,
    LIMITS,
    MAX_RUN_APPROVALS,
    type ProjectConfig,
    type ProjectConfigInput,
    projectConfigSchema,
    type ReleaseType,
    type Rule,
    SCHEMA_VERSION
} from './schema.ts'
export {
    GOOGLE_CHAT_SPACE,
    postsToWebhook,
    type TargetCheck,
    type TargetFault,
    targetFault,
    targetIssues
} from './target.ts'
export { holdsUrl } from './url.ts'
