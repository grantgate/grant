// SPDX-License-Identifier: Apache-2.0
// What an expression may call, by name. The library expands some calls by their name alone, whatever they are
// called on, so what may be called is listed here: what it and Grant had when this was written, less what is
// refused on purpose. A name on neither list is refused, one that an update of the library brings included.

import { said } from '@grantgate/words'
import { ExpressionError } from './issues.ts'
import { nearestName } from './nearest.ts'

export type CallKind = 'function' | 'method'

const names = (list: string): ReadonlySet<string> => new Set(list.split(' '))

export const CALLABLE: Record<CallKind, ReadonlySet<string>> = {
    function: names(
        'bool bytes double duration dyn has int pathsChanged semver semverCompare semverSatisfies size string timeOfDay timestamp uint'
    ),
    method: names(
        'all at base64 contains endsWith exists exists_one filter getDate getDayOfMonth getDayOfWeek getDayOfYear getFullYear getHours getMilliseconds getMinutes getMonth getSeconds glob hasValue hex indexOf join json lastIndexOf lowerAscii map matches none of replace size split startsWith string substring trim upperAscii value'
    )
}

/** Refused on purpose: `bind()` lets a value double at each level, and the others are of optional values. */
export const REFUSED: Record<CallKind, ReadonlySet<string>> = {
    function: names('type'),
    method: names('bind or orValue')
}

const written = (name: string, kind: CallKind) => (kind === 'method' ? `.${name}()` : `${name}()`)

/** Why `name` may not be called this way, or undefined when it may. */
export function refusedCall(name: string, kind: CallKind): ExpressionError | undefined {
    if (CALLABLE[kind].has(name)) return undefined

    if (REFUSED[kind].has(name)) {
        const call = written(name, kind)

        return new ExpressionError(
            'EXP-130',
            said('EXP-130.refused', { params: { name: call }, message: `\`${call}\` is not allowed` })
        )
    }

    const near = nearestName(name, CALLABLE[kind])
    const other = kind === 'method' ? 'function' : 'method'
    const call = written(name, kind)
    const none = `There is no \`${call}\``

    if (near) {
        const meant = written(near, kind)
        const message = `${none}; did you mean \`${meant}\`?`

        return new ExpressionError(
            'EXP-121',
            said('EXP-121.function_meant', { params: { name: call, meant }, message })
        )
    }

    if (CALLABLE[other].has(name)) {
        const write = other === 'method' ? `x.${name}()` : `${name}(x)`
        const message = `${none}; write \`${write}\``

        return new ExpressionError(
            'EXP-121',
            said('EXP-121.function_other', { params: { name: call, write }, message })
        )
    }

    return new ExpressionError('EXP-121', said('EXP-121.function', { params: { name: call }, message: none }))
}
