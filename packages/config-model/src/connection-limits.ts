// SPDX-License-Identifier: Apache-2.0
// The limits on who may use a connection, the one judgement of them, for every check to make, and what a
// configuration's check says of them (CFG-215, CFG-216).

import { joined, said } from '@grantgate/words'
import { type ConfigIssue, configIssue, type Segment, type Written } from './issues.ts'
import type { OrgConnection } from './references.ts'
import type { ProjectConfig } from './schema.ts'

/** Kept on the connection, and set by who manages the organization's connections. */
export interface ConnectionLimits {
    /** The projects that may use it: null is every project, and an empty list none. */
    projectIds: readonly string[] | null
    /** Its actions are sent only to a protected environment. */
    protectedOnly: boolean
}

export type ConnectionRefusal = 'project_not_allowed' | 'environment_not_protected'

/**
 * Why a project may not use a connection, or undefined where it may. `environment` is where the use is sent:
 * null where it is sent to no environment, and 'not_judged' for what belongs to none, as channels and
 * sources do.
 */
export function connectionRefusal(
    { projectIds, protectedOnly }: ConnectionLimits,
    projectId: string,
    environment: { protected: boolean } | null | 'not_judged'
): ConnectionRefusal | undefined {
    const wanted = projectId.toLowerCase()

    if (projectIds !== null && !projectIds.some((id) => id.toLowerCase() === wanted)) {
        return 'project_not_allowed'
    }
    if (protectedOnly && environment !== 'not_judged' && environment?.protected !== true) {
        return 'environment_not_protected'
    }

    return undefined
}

type Environment = ProjectConfig['environments'][number]

type Place = 'source' | 'health' | 'input' | 'action' | 'channel'

/** One place where a configuration names a connection: every place CFG-200 looks. */
export interface ConnectionUse {
    /** The kind of place and the ids of its item: what makes it the same use in another revision. */
    place: string
    connection: string
    pointer: Segment[]
    /** Where what goes from here is sent: 'not_judged' for what belongs to no environment. */
    environments: readonly Environment[] | 'not_judged'
    /** The place as a sentence names it. */
    named: string
}

export function connectionUses(config: ProjectConfig): ConnectionUse[] {
    const uses: ConnectionUse[] = []
    const environments = new Map(config.environments.map((each) => [each.id, each]))
    const add = (
        connection: string | undefined,
        place: string[],
        named: string,
        pointer: Segment[],
        where: ConnectionUse['environments']
    ) => {
        if (connection) {
            uses.push({ place: place.join(':'), connection, named, pointer, environments: where })
        }
    }

    config.sources.forEach((source, index) => {
        add(
            source.connection,
            ['source', source.id],
            `the source \`${source.id}\``,
            ['sources', index, 'connection'],
            'not_judged'
        )
    })
    config.environments.forEach((env, index) => {
        if (env.health.kind === 'connector') {
            add(
                env.health.connection,
                ['health', env.id],
                `the health check of \`${env.id}\``,
                ['environments', index, 'health', 'connection'],
                [env]
            )
        }
    })
    config.actions.forEach((action, index) => {
        const where = action.availability.environments.flatMap((id) => environments.get(id) ?? [])

        action.inputs.forEach((input, at) => {
            add(
                input.options?.remote?.connection,
                ['input', action.id, input.key],
                `the options of \`${input.key}\` in the action \`${action.id}\``,
                ['actions', index, 'inputs', at, 'options', 'remote', 'connection'],
                where
            )
        })
        add(
            action.executor.connection,
            ['action', action.id],
            `the action \`${action.id}\``,
            ['actions', index, 'executor', 'connection'],
            where
        )
    })
    config.channels.forEach((channel, index) => {
        add(
            channel.connection,
            ['channel', channel.id],
            `the channel \`${channel.id}\``,
            ['channels', index, 'connection'],
            'not_judged'
        )
    })

    return uses
}

/** The project a configuration is checked for. */
export interface ProjectInQuestion {
    /** Null for one that is being created, which no connection's list can name. */
    id: string | null
    /** What the project has published, if it can be read: what it already uses only warns. */
    published?: ProjectConfig | undefined
}

/**
 * CFG-215 where the project may not use a connection, CFG-216 where the connection sends only to protected
 * environments and the use is for others. An error where the use is new. Where the published configuration
 * has the same one, already refused the same way, a warning, so that another fix can still go out: the
 * dispatch and the rest refuse it either way.
 */
export function connectionLimitIssues(
    config: ProjectConfig,
    connections: ReadonlyMap<string, OrgConnection>,
    project: ProjectInQuestion
): ConfigIssue[] {
    const keyOf = ({ place, connection }: ConnectionUse) => `${place} ${connection}`
    const before = new Map(
        (project.published ? connectionUses(project.published) : []).map((use) => [keyOf(use), use])
    )
    const issues: ConfigIssue[] = []

    for (const use of connectionUses(config)) {
        const found = connections.get(use.connection)
        if (!found) continue

        const limits = { projectIds: found.projectIds ?? null, protectedOnly: found.protectedOnly ?? false }
        const same = before.get(keyOf(use))
        const name = `\`${found.name ?? use.connection}\``
        const add = (code: string, severity: 'error' | 'warning', message: Written) =>
            issues.push(configIssue(config, code, use.pointer, message, { id: use.connection }, severity))
        // What the sentences name the place by: the ids its kind of place is known by.
        const [kind, item = '', input = ''] = use.place.split(':')
        const told = { name: found.name ?? use.connection, place: kind as Place, item, input }
        const already = said('config.already_published', {
            message: 'The published configuration already does this, so it can still be published.'
        })
        /** The finding, and after it that publishing is not stopped by it. */
        const published = (finding: ReturnType<typeof said>, still: boolean): Written =>
            still ? joined([finding, already], []) : finding

        // A new project is in no list: '' is the id of none.
        if (connectionRefusal(limits, project.id ?? '', 'not_judged')) {
            const refused = said('CFG-215', {
                params: told,
                message: `This project may not use the connection ${name}, so nothing goes through it from ${use.named}. Choose another connection, or ask an owner or admin of the organization to allow the project.`
            })
            add('CFG-215', same ? 'warning' : 'error', published(refused, !!same))
            continue
        }
        if (!limits.protectedOnly || use.environments === 'not_judged') continue

        const open = use.environments.filter((env) => !env.protected)
        const some = open.length < use.environments.length
        if (some && open.length === 0) continue

        const only = `The connection ${name} sends only to protected environments`

        if (some) {
            const envs = open.map((env) => env.id)
            const names = envs.map((id) => `\`${id}\``).join(', ')

            add(
                'CFG-216',
                'warning',
                said('CFG-216.some', {
                    params: { ...told, envs },
                    message: `${only}, so from ${use.named} nothing is sent for ${names}. Make those protected or leave them out, choose another connection, or ask an owner or admin of the organization to change this one.`
                })
            )
            continue
        }

        const was =
            same && same.environments !== 'not_judged' && !same.environments.some((env) => env.protected)

        const none = said('CFG-216.none', {
            params: told,
            message: `${only}, and ${use.named} is for none, so nothing would be sent. Give it a protected environment, choose another connection, or ask an owner or admin of the organization to change this one.`
        })
        add('CFG-216', was ? 'warning' : 'error', published(none, !!was))
    }

    return issues
}
