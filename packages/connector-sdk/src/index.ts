// SPDX-License-Identifier: Apache-2.0
// Contract between Grant and its connectors (.plan/11).

export {
    GOOGLE_CHAT_SPACE,
    holdsUrl,
    PROJECT_ROLES,
    type ProjectRole,
    VAR_NAME
} from '@grantgate/config-model'
// What a connector says to a person, by id, so that a page can say it in another language.
export { type Joined, joined, type Sentence, said, type Words } from '@grantgate/words'
export * from './crypto.ts'
export { createFetchTransport } from './egress/fetch-transport.ts'
export {
    type Address,
    type AddressVerdict,
    classifyAddress,
    formatAddress,
    parseAddress,
    parseCidr
} from './egress/ip.ts'
export {
    type CheckedUrl,
    checkUrl,
    describeAllowlist,
    type EgressPolicy,
    NO_PRIVATE_ACCESS,
    type PrivateAllowlist,
    parseEgressAllowPrivate
} from './egress/policy.ts'
export {
    createSafeFetch,
    SAFE_FETCH_DEFAULTS,
    type SafeFetchOptions,
    type Transport,
    type TransportRequest,
    type TransportResponse
} from './egress/safe-fetch.ts'
export * from './errors.ts'
export { type Interpolation, templatePieces, textAround } from './template.ts'
export * from './types.ts'
