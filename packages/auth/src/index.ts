// SPDX-License-Identifier: Apache-2.0
// Authentication wiring and RBAC (.plan/12). Roles and permissions are canonical (.plan/01 §19.2).

// Project roles are part of the config document, so @grantgate/config-model owns them.
// Permissions live in @grantgate/config-model so core can name them too (token scopes).
export {
    CI_TOKEN_SCOPES,
    type CiTokenScope,
    PERMISSIONS,
    type Permission,
    PROJECT_ROLES,
    type ProjectRole
} from '@grantgate/config-model'
export { API_TOKEN_PREFIXES, createApiTokens } from './api-token.ts'
export {
    type Auth,
    type AuthConfig,
    type AuthDatabase,
    type AuthSession,
    CLIENT_IP_HEADER,
    createAuth,
    freshUntil,
    isFresh,
    type MemberProjectRoles,
    type MemberRemovalResult,
    type MemberRoles,
    type MemberRoleWrite,
    type OidcProvider,
    ORGANIZATION_LIMITS,
    SESSION,
    sessionCookieName,
    sessionValidUntil
} from './better-auth.ts'
export { type AuthCaller, MAX_USER_AGENT } from './caller.ts'
export {
    type Accepted,
    type FoundInvitation,
    type Invitation,
    type Invitations,
    mayGive,
    type PendingInvitation
} from './invitations.ts'
export type { OrgMember } from './members.ts'
export {
    ORG_ROLES,
    type OrgRole,
    permissionsOfOrgRole,
    permissionsOfProjectRoles,
    rolesCancellingOthers
} from './rbac.ts'
export { isRunApproverEligible, preventsSelfApproval, runApproverPrincipals } from './run-approver.ts'
export {
    createRunToken,
    createRunTokens,
    hashRunToken,
    isWellFormedRunToken,
    RUN_TOKEN_PREFIX,
    verifyRunToken
} from './run-token.ts'
export { actsForAnother, SESSION_CHANGED, VIEWER_HEADER } from './session-viewer.ts'
export { createSetupTokens, SETUP_TOKEN_PREFIX } from './setup-token.ts'
