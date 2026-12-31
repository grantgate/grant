// SPDX-License-Identifier: Apache-2.0
// Advice at publish (EXP-121): a condition gives a value that may be null straight to what fails on one, and
// has nothing that could be its guard (`bareUses`). Only warnings, beside what is said of names.

import type { ProjectConfig } from '@grantgate/config-model'
import { UNRECORDED_RELEASE_FACTS } from '@grantgate/config-model'
import { bareUses, type Held, mentionedNames, nullRulesOutTrue, orSides } from '@grantgate/expression'
import { said } from '@grantgate/words'
import { type ConditionPlace, code, consequences, mayBeEmpty, whereOf } from './condition-names.ts'
import { RELEASE_EVENT_NULLS } from './release-card.ts'
import { RUN_EVENT_NULLS } from './run-card.ts'
import { type Found, piece, type Told, told, worded } from './told.ts'

/** Whether a name holds null whatever happens, or only sometimes. */
type Null = 'always' | 'sometimes'

/** What a release is without when it was made without them (`releaseNamespace`). */
const SOMETIMES =
    /^(url|commit\.(sha|shortSha|branch)|version\.(prerelease|build)|buildUrl|authors\.\d+\.login|changes\.\d+\.(author|pr)|deployments\.[^.]+\.[^.]+)$/
/** What a rule's or an action's condition holds null where Grant was told no list (`runRuleContext`). */
const UNTOLD = /^(authors|changes|changesTruncated)$/
/** What is read through a position of such a list, which fails with the list. */
const ENTRY = /^(authors|changes)\.\d+(\.|$)/
/** What every release event holds the same: it carries no change list (07 §4.8). */
const UNCARRIED = /^changes(Truncated)?$/
const NUMBER = /^version\.(major|minor|patch)$/
/** What a release event holds as null, as Grant does not record it yet. */
const NOT_RECORDED = /^commit\.message$/
const RUN = new Map<string, Null>(Object.entries(RUN_EVENT_NULLS.run))
const ENVIRONMENT = new Map<string, Null>(Object.entries(RUN_EVENT_NULLS.environment))
const KIND = ['release.type', 'release.version.scheme']
/** Names that go null with what others say: a look at one of those may be the guard. */
const TOLD_BY = new Map([
    ['environment.freezeReason', ['environment.frozen']],
    ['release.commit.sha', ['release.commit.shortSha']],
    ['release.commit.shortSha', ['release.commit.sha']],
    ['release.changesTruncated', ['release.changes']],
    ...['major', 'minor', 'patch'].map((part): [string, string[]] => [`release.version.${part}`, KIND]),
    ['run.startedAt', ['type', 'status']],
    ['run.finishedAt', ['type', 'status']],
    ['run.durationSeconds', ['type', 'status', 'run.startedAt', 'run.finishedAt']]
])

export function conditionNullCheck(config: ProjectConfig) {
    return (place: ConditionPlace, source: string): Found[] => {
        const where = whereOf(config, place)

        if (where.length === 0) return []

        const routed = place.context === 'routing.when'
        const types = config.releaseTypes.filter(({ id }) => where.some((each) => each.types.includes(id)))
        const numberless = types.filter(({ version }) => version.scheme === 'none').length
        /** A name as its namespace and the rest: a route reads all but `project` under `event`. */
        const split = (path: Array<string | number>) => {
            const [namespace, ...rest] = routed && path[0] === 'event' ? path.slice(1) : path

            return [String(namespace), rest.join('.')] as const
        }
        const nullOf = (path: Array<string | number>): Null | undefined => {
            const [namespace, name] = split(path)

            if (namespace === 'project' && name === 'timezone' && !config.project.timezone) return 'always'
            if (routed && path[0] !== 'event') return undefined
            if (namespace === 'release') {
                if (NUMBER.test(name) && numberless > 0) {
                    return numberless === types.length ? 'always' : 'sometimes'
                }
                // Elsewhere reading what is not recorded fails, which is said of its name.
                if (routed && NOT_RECORDED.test(name)) return 'always'

                // A route reads its event's lists, which are never null.
                if (SOMETIMES.test(name)) return 'sometimes'

                return !routed && (UNTOLD.test(name) || ENTRY.test(name)) ? 'sometimes' : undefined
            }
            const hasEnvironment = routed || where.some((each) => each.environments.length > 0)
            if (namespace === 'environment') return hasEnvironment ? ENVIRONMENT.get(name) : undefined
            if (namespace === 'run') return routed ? RUN.get(name) : undefined
            // A route passes over what Grant does not know of who runs; a form is told.
            if (namespace === 'actor')
                return !routed && /^(email|orgRole)$/.test(name) ? 'sometimes' : undefined

            const input =
                'action' in place ? place.action.inputs.find((each) => each.key === name) : undefined

            return namespace === 'inputs' && input && mayBeEmpty(input) ? 'sometimes' : undefined
        }
        /** Holds one value whatever happens: what takes it may never come to what else it reads. */
        const fixed = (path: Array<string | number>) => {
            const [namespace, name] = split(path)

            if ((namespace === 'environment' && name === 'locked') || nullOf(path) === 'always') return true
            if (routed && namespace === 'release' && UNCARRIED.test(name)) return true

            // What stands under an unrecorded fact too.
            const facts = [name, name.split('.')[0] as string]

            return namespace === 'release' && facts.some((fact) => UNRECORDED_RELEASE_FACTS.has(fact))
        }

        /** A path as a route's names are written without `event`. */
        const short = (path: Array<string | number>) => split(path).filter(Boolean).join('.')
        const mentions = mentionedNames(source, place.context)
        const mentioned = new Set(mentions.map(({ path }) => short(path)))
        // A release event has none of the parts, so a look at one of them guards what is under the others.
        const partAsked = mentions.some(({ path, asked }) =>
            /^(environment|action|run|actor)$/.test(short(path.slice(0, asked ? 2 : undefined)))
        )
        const looked = (names: readonly string[] = []) => names.some((name) => mentioned.has(name))
        // A release event passes over a route it could never make true (`routeEvent`).
        const reachable = routed && !nullRulesOutTrue(source, place.context, { event: RELEASE_EVENT_NULLS })

        /** What goes null with a list of a release, and how a condition comes to fail on it. */
        const holds = (path: Array<string | number>): Held | undefined => {
            const [namespace, name] = split(path)

            if (routed || namespace !== 'release') return undefined
            if (ENTRY.test(name)) return 'entry'
            if (!UNTOLD.test(name)) return undefined

            return name === 'changesTruncated' ? 'yes-or-no' : 'list'
        }

        const uses = bareUses(source, place.context, fixed, holds)
        /** The lists a finding is of already, which what is read under them need not say again. */
        const bare = new Set(uses.map(({ path }) => short(path)))
        const guardWith = (check: string) =>
            piece(
                said('condition.guard', { params: { code: check }, message: `Guard it with \`${check}\`.` })
            )
        const stops = uses.flatMap(({ path, by }): Told[] => {
            const [namespace] = split(path)
            const held = nullOf(path)
            // What stands over it is missing on a release event, which the event's type may rule out.
            const part = path[0] === 'event' && /^(environment|run|actor)$/.test(namespace)
            const over = part && reachable && !partAsked && !looked(['type', 'status'])

            if (looked(TOLD_BY.get(short(path))) || (!held && !over)) return []

            const under = holds(path) === 'entry'
            const list = path.slice(0, 2)
            // The read itself may be null beside the list, and then only what takes it fails on that.
            const itself = !under || (by !== '' && SOMETIMES.test(split(path)[1]))

            if (under && !itself && bare.has(short(list))) return []

            const guard = [
                (over || under) && `${code(list)} != null`,
                held && itself && `${code(path)} != null`
            ]
            const taken = by ? `\`${by}\`` : 'the condition'
            const fails =
                under && !itself
                    ? said('nulls.under', {
                          params: { list: code(list), name: code(path) },
                          message: `\`${code(list)}\` may be null here, and reading \`${code(path)}\` fails when it is`
                      })
                    : said('nulls.taken', {
                          params: { name: code(path), by: by || '', named: by ? 'yes' : 'no' },
                          message: `\`${code(path)}\` may be null here, and ${taken} fails when it is null`
                      })
            const then = consequences(config, place)[1]

            return [told`${piece(fails)}, ${then}. ${guardWith(guard.filter(Boolean).join(' && '))}`]
        })

        const alternatives = routed ? [] : orSides(source, place.context)
        const names = (path?: Array<string | number>) => (path ? short(path) : '')
        // A look at the list guards whether there is more only from the same side of an `||`: beside it, the
        // `||` takes the null all the same.
        if (
            alternatives.some(({ alone }) => names(alone) === 'release.changesTruncated') &&
            alternatives.some(({ notNull }) => notNull.some((path) => names(path) === 'release.changes')) &&
            !alternatives.some(({ isNull }) => /^release\.changes(Truncated)?$/.test(names(isNull)))
        ) {
            const fails = said('nulls.or', {
                message: '`release.changesTruncated` may be null here, and `||` fails when it is null'
            })
            const then = consequences(config, place)[1]
            const check = 'release.changes != null && (… || release.changesTruncated)'

            stops.push(told`${piece(fails)}, ${then}. ${guardWith(check)}`)
        }

        // Two reads under one list fail for one reason.
        return [...new Map(stops.map((why) => [why.message, why])).values()].map((why) => ({
            code: 'EXP-121',
            severity: 'warning',
            ...worded(why)
        }))
    }
}
