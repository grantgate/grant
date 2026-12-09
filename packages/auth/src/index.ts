// SPDX-License-Identifier: Apache-2.0
// Authentication wiring and RBAC (.plan/12). Roles and permissions are canonical (.plan/01 §19.2).

export const ORG_ROLES = ['owner', 'admin', 'member'] as const
export type OrgRole = (typeof ORG_ROLES)[number]

// Project roles are part of the config document, so @grantgate/config-model owns them.
export { PROJECT_ROLES, type ProjectRole } from '@grantgate/config-model'

export const PERMISSIONS = [
    'org.manage',
    'org.connections.manage',
    'org.guardrails.manage',
    'project.create',
    'project.configure',
    'project.publish',
    'project.access.manage',
    'release.create',
    'action.run',
    'run.approve',
    'run.cancel',
    'run.takeover',
    'audit.read',
    'audit.export',
    'secret.write',
    'token.manage'
] as const
export type Permission = (typeof PERMISSIONS)[number]
export {
    type Auth,
    type AuthConfig,
    type AuthDatabase,
    type AuthSession,
    CLIENT_IP_HEADER,
    createAuth,
    isFresh,
    type OidcProvider,
    ORGANIZATION_LIMITS,
    SESSION,
    sessionCookieName
} from './better-auth.ts'
export {
    createRunToken,
    createRunTokens,
    hashRunToken,
    isWellFormedRunToken,
    RUN_TOKEN_PREFIX,
    verifyRunToken
} from './run-token.ts'
export { createSetupTokens, SETUP_TOKEN_PREFIX } from './setup-token.ts'
