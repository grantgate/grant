// SPDX-License-Identifier: Apache-2.0
// The people of an organization (12 §12.3): owners and admins read its member list. Nobody else opens it.

import { useQuery } from '@tanstack/react-query'
import { apiFor, type OrgRole } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'

const TITLE = 'Members'
const MANAGE = 'org.manage'
const ROLE_NAMES = { owner: 'Owner', admin: 'Admin', member: 'Member' } satisfies Record<OrgRole, string>

const roleName = (part: string) => (Object.hasOwn(ROLE_NAMES, part) ? ROLE_NAMES[part as OrgRole] : part)

/** The parts of a stored role, as its several names are written. */
export const roleParts = (role: string) =>
    role
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)

/** The role as people read it: one or several stored names, and anything unknown as it was stored. */
export const roleWords = (role: string) => roleParts(role).map(roleName).join(', ')

export function Members() {
    return (
        <OrgGate
            title={TITLE}
            permission={MANAGE}
            wide
            denied={<p>Only owners and admins of the organization can see its members. Ask one of them.</p>}
        >
            {(me, organization) => (
                <MemberList organization={organization} canManage={me.permissions.includes(MANAGE)} />
            )}
        </OrgGate>
    )
}

function MemberList({ organization, canManage }: { organization: PinnedOrganization; canManage: boolean }) {
    const { id: org, viewer, stopped, someoneElse } = organization
    const client = apiFor(org, viewer)
    const members = useQuery({
        queryKey: ['members', org, viewer],
        queryFn: () => client.members(),
        enabled: !stopped && canManage
    })
    useAskAgainOnError(members.error)

    return (
        <div className="space-y-4" hidden={someoneElse || !canManage}>
            <p className="lede">Who is in the organization.</p>

            <section className="space-y-2">
                <h2 className="h">Members</h2>
                {members.isPending && <p>Loading members…</p>}
                <ErrorNote error={members.error}>
                    <button type="button" className="underline" onClick={() => void members.refetch()}>
                        Try again
                    </button>
                </ErrorNote>
                {members.data?.items.length === 0 && <p className="help">No members yet.</p>}
                {members.data && members.data.items.length > 0 && (
                    <table className="ledger">
                        <thead>
                            <tr>
                                <th scope="col">Member</th>
                                <th scope="col">Email</th>
                                <th scope="col">Role</th>
                            </tr>
                        </thead>
                        <tbody>
                            {members.data.items.map((member) => (
                                <tr key={member.id}>
                                    <th scope="row">
                                        <span className="ledger__free">{member.name}</span>
                                    </th>
                                    <td data-label="Email">
                                        <span className="ledger__free">{member.email}</span>
                                    </td>
                                    <td data-label="Role">{roleWords(member.role)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>
        </div>
    )
}
