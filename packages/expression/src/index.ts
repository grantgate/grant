// SPDX-License-Identifier: Apache-2.0
// CEL conditions and `{{ path }}` templates (.plan/07). The CEL engine stays behind this module so it
// can be replaced without touching callers (D-04).

export { type BareUse, bareUses, type Held, type OrSide, orSides } from './bare-uses.ts'
export {
    type CompiledProgram,
    compileCel,
    conditionsOn,
    type Evaluation,
    evaluateCel,
    evaluateCondition,
    LIMITS,
    MAX_FACT_CHANGES
} from './cel.ts'
export { newPatternCap, type WorkBudget } from './cel-library.ts'
export {
    type Comparison,
    comparisonsOf,
    type Operand,
    type YesOrNoName,
    yesOrNoNames
} from './comparisons.ts'
export { compilingFreely, compilingWithin, OverCap, type PatternCap } from './compile-cap.ts'
export { allows, CONTEXTS, type ContextId, NAMESPACES, type Namespace, STRICT_CONTEXTS } from './contexts.ts'
export {
    checkGlobRegex,
    globMatches,
    globToRe2,
    type Re2Match,
    re2Find,
    re2FullMatch,
    re2GroupNames,
    re2Groups,
    re2Matches,
    semverCompare,
    semverSatisfies
} from './functions.ts'
export { ExpressionError, type Issue } from './issues.ts'
export { type Mention, mentionedNames } from './mentioned.ts'
export { judgeNames, type NameJudgement, type NameRead, type Presence, type PresenceOf } from './names.ts'
export { nearestName } from './nearest.ts'
export { nullRulesOutTrue } from './over-null.ts'
export { keptShare, TOO_LARGE } from './re2-library.ts'
export {
    type ConfigNode,
    checkTemplate,
    type FieldPolicy,
    interpolationAt,
    isSecret,
    parseTemplate,
    parseTimestamp,
    type Rendered,
    type RenderOptions,
    render,
    SecretRef,
    SecretString,
    stableJson,
    stringify,
    type Target,
    TEMPLATE_LIMITS,
    type TemplateAst,
    type TemplatePart
} from './template.ts'
