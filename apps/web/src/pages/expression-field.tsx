// SPDX-License-Identifier: Apache-2.0
// A box for an expression (CEL), with the problems that whoever uses it has found in it.

import { CheckedText, type CheckedTextProps } from './checked-text.tsx'

export const ExpressionField = (props: CheckedTextProps) => (
    <CheckedText {...props} rows={3} className="input input--code" spellCheck={false} autoCapitalize="off" />
)
