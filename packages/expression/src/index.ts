// SPDX-License-Identifier: Apache-2.0
// CEL conditions and `{{ path }}` templates (.plan/07). The CEL engine stays behind this module so it
// can be replaced without touching callers (D-04).

export {
    type CompiledProgram,
    compileCel,
    type Evaluation,
    evaluateCel,
    evaluateCondition,
    LIMITS
} from './cel.ts'
export { allows, CONTEXTS, type ContextId, NAMESPACES, type Namespace, STRICT_CONTEXTS } from './contexts.ts'
export {
    globMatches,
    type Re2Match,
    re2FullMatch,
    re2GroupNames,
    re2Groups,
    re2MatchAll,
    re2Matches,
    semverCompare,
    semverSatisfies
} from './functions.ts'
export { ExpressionError, type Issue } from './issues.ts'
export {
    type ConfigNode,
    checkTemplate,
    type FieldPolicy,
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
