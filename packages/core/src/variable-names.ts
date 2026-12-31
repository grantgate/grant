// SPDX-License-Identifier: Apache-2.0
// A variable the project does not have, where no other check says so (CFG-718): in a card, the link of an
// issue, what an input starts with, and where its options are loaded from. Only ever a warning, so that what
// was published with one keeps running.

import type { ProjectConfig } from '@grantgate/config-model'
import { type ContextId, mentionedNames, parseTemplate } from '@grantgate/expression'
import { said } from '@grantgate/words'
import { MAX_SUGGESTIONS, suggester, written } from './template-names.ts'
import { type Found, piece, told, worded } from './told.ts'

/** What `project.vars` names: a variable, when the name is written out. */
const nameRead = (path: readonly (string | number)[]) =>
    path[0] === 'project' && path[1] === 'vars' && typeof path[2] === 'string' ? path[2] : undefined

export function variableNameCheck(config: ProjectConfig) {
    const vars = new Set(config.variables.map((variable) => variable.key))
    const suggest = suggester({ left: MAX_SUGGESTIONS })

    /** `shows` is what stands there; unsaid of a text that nothing renders yet. */
    const warn = (name: string, shows: 'default' | 'nothing' | 'unsaid'): Found => {
        const so = {
            default: ', so only its `default` is ever written there',
            nothing: ', so nothing is written there',
            unsaid: ''
        }[shows]
        const why = said('CFG-718', {
            params: { name: written([name]), shows },
            message: `The project has no variable \`${written([name])}\`${so}. Add it to \`variables\`, or correct the name.`
        })
        const meant = suggest('project.vars', name, () => vars)

        return { code: 'CFG-718', severity: 'warning', ...worded(told`${piece(why)}${meant}`) }
    }
    const missing = (name: string | undefined): name is string => name !== undefined && !vars.has(name)
    // A name read twice is said once.
    const once = (found: Found[]) => [...new Map(found.map((each) => [each.message, each])).values()]

    return {
        /** What a card writes. A name that is not there renders as nothing. */
        card(source: string): Found[] {
            return once(
                (parseTemplate(source).ast?.parts ?? []).flatMap((part) => {
                    if (part.kind !== 'interpolation') return []
                    const name = nameRead(part.path)
                    if (!missing(name)) return []
                    const filled = part.filters.some((filter) => filter.name === 'default')

                    return [warn(name, filled ? 'default' : 'nothing')]
                })
            )
        },
        /** A template that nothing renders yet, so nothing is said of what it would show. */
        template(source: string): Found[] {
            return once(
                (parseTemplate(source).ast?.parts ?? []).flatMap((part) => {
                    const name = part.kind === 'interpolation' ? nameRead(part.path) : undefined

                    return missing(name) ? [warn(name, 'unsaid')] : []
                })
            )
        },
        /** A CEL expression that nothing evaluates yet. One that does not compile is told of as that. */
        expression(source: string, context: ContextId): Found[] {
            return once(
                mentionedNames(source, context).flatMap(({ path }) => {
                    const name = nameRead(path)

                    return missing(name) ? [warn(name, 'unsaid')] : []
                })
            )
        }
    }
}
