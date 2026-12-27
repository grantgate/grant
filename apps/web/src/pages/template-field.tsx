// SPDX-License-Identifier: Apache-2.0
// A box for a text with `{{ path }}` values in it, with the problems that whoever uses it has found in it.

import { CheckedText, type CheckedTextProps } from './checked-text.tsx'

export const TemplateField = (props: CheckedTextProps) => (
    <CheckedText {...props} rows={2} className="input" />
)
