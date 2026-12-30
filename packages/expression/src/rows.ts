// SPDX-License-Identifier: Apache-2.0
// A condition as the rows of a form, and back. The dashboard loads this by itself: it takes the CEL library to
// parse with, whose evaluator comes along, and leaves out what compiles a condition here and RE2.

export { type ReadRows, type Refused, type RowsRefused, readRows } from './rows-read.ts'
export {
    type BuiltInField,
    type ConditionRow,
    type ConditionRows,
    type DeclaredFields,
    type DeclaredKind,
    type DeploymentField,
    deploymentField,
    deploymentPlace,
    EVENT_FIELDS,
    type EventField,
    isDeclaredNumber,
    plain,
    ROW_FIELDS,
    type RowField,
    type RowKind,
    type RowOp,
    type RowScope,
    rowKind,
    rowOps,
    type WrittenRows,
    writeRows
} from './rows-write.ts'
