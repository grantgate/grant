// SPDX-License-Identifier: Apache-2.0
// Better Auth tables on SQLite and D1 (.plan/10 §5.1, D-10.1): `auth_` names, UUIDv7 ids, snake_case
// columns. Property names are Better Auth's field names, which is how its Drizzle adapter finds columns.
// Timestamps are ISO text like every other SQLite table (.plan/10 §3.2).

import { customType, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

const timestamp = customType<{ data: Date; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value) => value.toISOString(),
    fromDriver: (value) => new Date(value)
})

const bool = (name: string) => integer(name, { mode: 'boolean' })

export const authUser = sqliteTable(
    'auth_user',
    {
        id: text('id').primaryKey(),
        name: text('name').notNull(),
        email: text('email').notNull(),
        emailVerified: bool('email_verified').notNull().default(false),
        image: text('image'),
        // Set when setup completes, never from a request (12 §3.2, D-12.24).
        isInstanceAdmin: bool('is_instance_admin').notNull().default(false),
        createdAt: timestamp('created_at').notNull(),
        updatedAt: timestamp('updated_at').notNull()
    },
    (t) => [uniqueIndex('auth_user_email').on(t.email)]
)

export const authSession = sqliteTable(
    'auth_session',
    {
        id: text('id').primaryKey(),
        token: text('token').notNull(),
        userId: text('user_id')
            .notNull()
            .references(() => authUser.id, { onDelete: 'cascade' }),
        expiresAt: timestamp('expires_at').notNull(),
        ipAddress: text('ip_address'),
        userAgent: text('user_agent'),
        activeOrganizationId: text('active_organization_id'),
        activeTeamId: text('active_team_id'),
        createdAt: timestamp('created_at').notNull(),
        updatedAt: timestamp('updated_at').notNull(),
        // Grant's own, not a Better Auth field: when this session was last proved with a passkey (12 §6).
        passkeyAt: timestamp('passkey_at')
    },
    (t) => [uniqueIndex('auth_session_token').on(t.token), index('auth_session_user').on(t.userId)]
)

export const authAccount = sqliteTable(
    'auth_account',
    {
        id: text('id').primaryKey(),
        accountId: text('account_id').notNull(),
        providerId: text('provider_id').notNull(),
        userId: text('user_id')
            .notNull()
            .references(() => authUser.id, { onDelete: 'cascade' }),
        accessToken: text('access_token'),
        refreshToken: text('refresh_token'),
        idToken: text('id_token'),
        accessTokenExpiresAt: timestamp('access_token_expires_at'),
        refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
        scope: text('scope'),
        password: text('password'),
        createdAt: timestamp('created_at').notNull(),
        updatedAt: timestamp('updated_at').notNull()
    },
    (t) => [
        index('auth_account_user').on(t.userId),
        uniqueIndex('auth_account_provider').on(t.providerId, t.accountId)
    ]
)

export const authVerification = sqliteTable(
    'auth_verification',
    {
        id: text('id').primaryKey(),
        identifier: text('identifier').notNull(),
        value: text('value').notNull(),
        expiresAt: timestamp('expires_at').notNull(),
        createdAt: timestamp('created_at').notNull(),
        updatedAt: timestamp('updated_at').notNull()
    },
    (t) => [index('auth_verification_identifier').on(t.identifier)]
)

export const authOrganization = sqliteTable(
    'auth_organization',
    {
        id: text('id').primaryKey(),
        name: text('name').notNull(),
        slug: text('slug').notNull(),
        logo: text('logo'),
        metadata: text('metadata'),
        createdAt: timestamp('created_at').notNull()
    },
    (t) => [uniqueIndex('auth_organization_slug').on(t.slug)]
)

export const authMember = sqliteTable(
    'auth_member',
    {
        id: text('id').primaryKey(),
        organizationId: text('organization_id')
            .notNull()
            .references(() => authOrganization.id, { onDelete: 'cascade' }),
        userId: text('user_id')
            .notNull()
            .references(() => authUser.id, { onDelete: 'cascade' }),
        role: text('role').notNull(),
        createdAt: timestamp('created_at').notNull()
    },
    (t) => [
        uniqueIndex('auth_member_org_user').on(t.organizationId, t.userId),
        index('auth_member_user').on(t.userId)
    ]
)

export const authInvitation = sqliteTable(
    'auth_invitation',
    {
        id: text('id').primaryKey(),
        organizationId: text('organization_id')
            .notNull()
            .references(() => authOrganization.id, { onDelete: 'cascade' }),
        email: text('email').notNull(),
        role: text('role'),
        // Better Auth stores invitations to several teams as a comma-separated list of ids.
        teamId: text('team_id'),
        status: text('status').notNull(),
        expiresAt: timestamp('expires_at').notNull(),
        inviterId: text('inviter_id')
            .notNull()
            .references(() => authUser.id, { onDelete: 'cascade' }),
        createdAt: timestamp('created_at').notNull()
    },
    (t) => [index('auth_invitation_org').on(t.organizationId), index('auth_invitation_email').on(t.email)]
)

export const authTeam = sqliteTable(
    'auth_team',
    {
        id: text('id').primaryKey(),
        name: text('name').notNull(),
        organizationId: text('organization_id')
            .notNull()
            .references(() => authOrganization.id, { onDelete: 'cascade' }),
        memberCount: integer('member_count').notNull().default(0),
        createdAt: timestamp('created_at').notNull(),
        updatedAt: timestamp('updated_at')
    },
    (t) => [index('auth_team_org').on(t.organizationId)]
)

export const authTeamMember = sqliteTable(
    'auth_team_member',
    {
        id: text('id').primaryKey(),
        teamId: text('team_id')
            .notNull()
            .references(() => authTeam.id, { onDelete: 'cascade' }),
        userId: text('user_id')
            .notNull()
            .references(() => authUser.id, { onDelete: 'cascade' }),
        membershipKey: text('membership_key'),
        createdAt: timestamp('created_at')
    },
    (t) => [
        index('auth_team_member_team').on(t.teamId),
        index('auth_team_member_user').on(t.userId),
        uniqueIndex('auth_team_member_key').on(t.membershipKey)
    ]
)

export const authPasskey = sqliteTable(
    'auth_passkey',
    {
        id: text('id').primaryKey(),
        name: text('name'),
        publicKey: text('public_key').notNull(),
        userId: text('user_id')
            .notNull()
            .references(() => authUser.id, { onDelete: 'cascade' }),
        credentialID: text('credential_id').notNull(),
        counter: integer('counter').notNull(),
        deviceType: text('device_type').notNull(),
        backedUp: bool('backed_up').notNull(),
        transports: text('transports'),
        aaguid: text('aaguid'),
        createdAt: timestamp('created_at')
    },
    (t) => [
        index('auth_passkey_user').on(t.userId),
        uniqueIndex('auth_passkey_credential').on(t.credentialID)
    ]
)

/** Keyed by the model names @grantgate/auth configures (D-10.1). */
export const sqliteAuthSchema = {
    auth_user: authUser,
    auth_session: authSession,
    auth_account: authAccount,
    auth_verification: authVerification,
    auth_organization: authOrganization,
    auth_member: authMember,
    auth_invitation: authInvitation,
    auth_team: authTeam,
    auth_team_member: authTeamMember,
    auth_passkey: authPasskey
}
