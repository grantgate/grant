// SPDX-License-Identifier: Apache-2.0
// Domain services: run engine, locks, rules, guards and release ingest (.plan/09, .plan/10).

export { ruleApplies } from '@grantgate/config-model'
export {
    type ActionAvailability,
    type ActionRuleContext,
    type ActionRuleEffects,
    type ActionRules,
    type AppliedActionRule,
    type Asking,
    actionAvailability,
    actionRuleVersion,
    blockedByRules,
    evaluateActionRules,
    matchesActionTarget,
    offeredEffects,
    ruleEffectsFor,
    TOO_MUCH_TOGETHER,
    type TooLarge,
    tooLargeSaid,
    writtenRelease
} from './action-rules.ts'
export {
    type AnnounceError,
    type AnnounceInput,
    type AnnounceOutcome,
    type AnnouncePorts,
    type AnnounceResult,
    announceRelease,
    channelCardJobKey,
    MAX_ANNOUNCE_ATTEMPTS,
    matchTag,
    matchTagByType,
    newCardJobKey,
    RELEASE_CARD_JOB
} from './announce.ts'
export {
    API_TOKEN_DAYS,
    API_TOKEN_NAME_MAX,
    API_TOKEN_TOUCH_MS,
    type ApiTokenError,
    type ApiTokenPorts,
    authenticateApiToken,
    type IssueCiTokenInput,
    issueCiToken,
    tokenAllows
} from './api-tokens.ts'
export { type BusinessHoursOutcome, businessHoursAt } from './business-hours.ts'
export { type CalendarOutcome, type CalendarState, calendarAt } from './calendar.ts'
export { createChangeFeed } from './changes.ts'
export {
    type ChecklistPerson,
    type ChecklistRules,
    type ChecklistTick,
    checklistTicks,
    mayWorkOnChecklist,
    missingForSuccess
} from './checklist.ts'
export { conditionTypeCheck } from './condition-types.ts'
export {
    type ConfigCheck,
    type ConfigCheckContext,
    checkConfig,
    checkRules,
    DEFAULT_GUARDRAILS,
    type OwnSecret,
    type PreparedPublish,
    preparePublish,
    type RuleProblem
} from './config-check.ts'
export {
    type Deployment,
    type DeploymentRun,
    type Deployments,
    deploymentStamp,
    deploymentsOf,
    readsDeployments,
    succeededEnvironments
} from './deployments.ts'
export {
    CORRELATION_INTERVAL_MS,
    CORRELATION_WINDOW_MS,
    DEFAULT_RUN_TIMEOUT_MS,
    type DispatchAccepted,
    type DispatchInput,
    type DispatchOutcome,
    type DispatchPorts,
    type DispatchTarget,
    dispatchRun,
    IN_FLIGHT_GRACE_MS,
    MAX_DISPATCH_RETRIES,
    RECONCILE_FIRST_MS,
    RETRY_CLOCK_SKEW_MS,
    type ReconcileOutcome,
    reconcileUncertainDispatch,
    STATUS_BACKOFF_MS,
    spentDispatchAttempts,
    TOKEN_GRACE_MS
} from './dispatch.ts'
export { executorIssues, isUnbound, sourcedSettings } from './executor-check.ts'
export { executorFieldPolicy } from './executor-fields.ts'
export { type FixedDateFreezeOutcome, fixedDateFreezeAt } from './fixed-date-freeze.ts'
export { uuidv7, uuidv7Generator } from './ids.ts'
export { type ImportRisks, importRisks } from './import-risks.ts'
export { type LocalRunInput, type LocalRunOutcome, startLocalRun } from './local-run.ts'
export { type LockSettings, type LockTarget, type RunLocks, runLocks } from './lock.ts'
export { type MemberShortfall, memberShortfalls } from './member-check.ts'
export { matchingPatternsIssue } from './pattern-check.ts'
export { isPlainRefusal } from './plain-refusal.ts'
export type {
    ApiTokenKind,
    ApiTokenQuery,
    ApiTokenRecord,
    ApiTokenRepository,
    ApiTokens,
    Change,
    ChangeFeed,
    Clock,
    CompleteSetupResult,
    CompleteSetupWrite,
    ConfigMembers,
    CreateReleaseResult,
    DispatchEvidence,
    ExecutorChecks,
    ExecutorFinding,
    ExecutorInput,
    ExternalRunRef,
    IdGenerator,
    JobType,
    LastSucceededRun,
    NewApiToken,
    NewJob,
    NewRelease,
    NewReleaseEvent,
    NewRunEvent,
    OrgScope,
    ReleaseChanges,
    ReleaseRecord,
    ReleaseRepository,
    ReleaseSummary,
    ReleaseUpdate,
    ReleaseWrite,
    RunDetail,
    RunHistoryRepository,
    RunLink,
    RunPatch,
    RunRepository,
    RunResult,
    RunTokens,
    RunTransition,
    SetupRepository,
    SetupState,
    SetupTokenRecord,
    SetupTokens,
    StoreClock,
    TimeWindow
} from './ports.ts'
export { JOB_TYPES, MAX_SETUP_TOKENS } from './ports.ts'
export {
    type ProviderStatus,
    type ReconcileRunInput,
    type ReconcileRunOutcome,
    type ReconcileTarget,
    reconcileRun
} from './reconcile-run.ts'
export { type RecurringFreezeOutcome, recurringFreezeAt } from './recurring-freeze.ts'
export { redactSecrets, storedText } from './redact.ts'
export {
    asksApproval,
    inOrder,
    placeActions,
    type ReleasePlaces,
    releaseButtons,
    releasePlaces,
    runRuleContext
} from './release-actions.ts'
export {
    MAX_AUTHOR_COMMITS,
    MAX_AUTHOR_LOGIN,
    MAX_AUTHOR_NAME,
    MAX_AUTHORS,
    type ReleaseAuthor,
    read as keptName
} from './release-authors.ts'
export {
    type CardProject,
    type CardRecommendation,
    grantPage,
    projectNamespace,
    type RoutedChannels,
    releaseCardEvent,
    releaseCardInput,
    releaseCardKey,
    releaseEventNamespace,
    releaseNamespace,
    routeEvent,
    selectCardTemplate
} from './release-card.ts'
export {
    type ChangeList,
    changeEntry,
    isPlainLink,
    type KeptChange,
    keptBuildUrl,
    keptChanges,
    MAX_CHANGES
} from './release-changes.ts'
export { branchOf } from './release-status.ts'
export {
    type FieldIssue,
    type FieldValue,
    hasUnsafeChars,
    MAX_TAG_LENGTH,
    matchReleaseType,
    type ResolvedFields,
    resolveFields,
    type TagInput,
    type TagSource,
    type TypeMatch
} from './release-type.ts'
export {
    parseVersion,
    type ReleaseVersion,
    VersionFormatError,
    versionCaptures,
    versionSortKey
} from './release-version.ts'
export {
    type RouteTrial,
    type RouteTrialResult,
    type RouteTried,
    TRIED_EVENTS,
    type TriedEvent,
    tryRoutes
} from './route-trial.ts'
export {
    decideRunApproval,
    type RunApprovalDecision,
    type RunApprovalOutcome
} from './run-approval-decision.ts'
export { approverList, runApprovalPolicy, runApprovalRequirement } from './run-approval-policy.ts'
export {
    type AuthenticatedRun,
    appendRunEventByCallback,
    authenticateRunToken,
    CALLBACK_MISMATCH,
    CALLBACK_STATUSES,
    CANCELLED_UNCONFIRMED,
    type CallbackError,
    type CallbackEventEvidence,
    type CallbackEventOutcome,
    type CallbackMismatch,
    type CallbackPorts,
    type CallbackResult,
    type CallbackResultEvidence,
    type CallbackResultIssue,
    type CallbackStartEvidence,
    type CallbackStatus,
    EVENTS_GRACE_MS,
    type EventInput,
    endedByProvider,
    type FinishInput,
    finishRunByCallback,
    finishRunByReport,
    type GuardedCallbackResults,
    type GuardedRunDetail,
    isStorableText,
    joinReportedWords,
    noteRunByReport,
    type ReportedBy,
    type ReportedWords,
    splitReportedWords
} from './run-callback.ts'
export {
    builtAgain,
    type CardDecision,
    type CardPerson,
    cardKeyOf,
    RUN_CARD_JOB,
    RUN_CARD_PRIORITY,
    type RunCardFacts,
    type RunCardPeople,
    type RunCardPlacement,
    type RunCardRun,
    routeRunEvent,
    runCardKey,
    runCardPlacements,
    runEventNamespace,
    runWasSent
} from './run-card.ts'
export { approvalButtons, type ReasonWording, runCardInput } from './run-card-input.ts'
export { finishedRunCardTiming } from './run-card-timing.ts'
export {
    inputSupported,
    inputsActivation,
    type RunInputIssue,
    type RunInputValue,
    validateRunInputs
} from './run-inputs.ts'
export {
    MAX_RUN_SNAPSHOT_CHARS,
    type RunReleaseSnapshot,
    readRunReleaseSnapshot,
    runReleaseSnapshot,
    runReleaseSnapshotText
} from './run-release-snapshot.ts'
export { runUnstarted, type StoredRunStart } from './run-unstarted.ts'
export { type SecretPlace, type SecretUse, secretReads, secretUse } from './secret-uses.ts'
export {
    type CompleteSetupInput,
    checkSetupToken,
    completeSetup,
    missingSetupTokenError,
    ORGANIZATION_NAME_MAX,
    ORGANIZATION_SLUG,
    ORGANIZATION_SLUG_MAX,
    organizationIssues,
    SETUP_TOKEN_TTL_MS,
    type SetupError,
    type SetupPorts,
    type StartSetupResult,
    startSetup
} from './setup.ts'
export { namesTeamsOnly } from './unavailable.ts'
export { newWorkBudget } from './work-budget.ts'
