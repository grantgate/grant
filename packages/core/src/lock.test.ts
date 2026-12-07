// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { lockKey } from './lock.ts'

const target = { projectId: 'p1', actionId: 'ota', releaseId: 'r1', environmentId: 'production' }

describe('lockKey', () => {
    it('makes actions in one group collide on the same release', () => {
        const ota = lockKey({ scope: 'release', group: 'ship' }, target)
        const native = lockKey({ scope: 'release', group: 'ship' }, { ...target, actionId: 'native' })

        expect(ota).toBe('p1:ship:r:r1')
        expect(native).toBe(ota)
    })

    it('separates environments for release_environment and defaults the group to the action', () => {
        expect(lockKey({ scope: 'release_environment' }, target)).toBe('p1:action:ota:r:r1:e:production')
        expect(lockKey({ scope: 'release_environment' }, { ...target, environmentId: 'staging' })).toBe(
            'p1:action:ota:r:r1:e:staging'
        )
    })

    it('locks a whole environment regardless of action or group', () => {
        expect(lockKey({ scope: 'environment', group: 'ship' }, target)).toBe('p1:e:production')
        expect(lockKey({ scope: 'environment' }, { ...target, actionId: 'migrate' })).toBe('p1:e:production')
    })

    it('takes no lock for scope none', () => {
        expect(lockKey({ scope: 'none' }, target)).toBeNull()
    })

    it('refuses an environment lock without an environment', () => {
        expect(() => lockKey({ scope: 'environment' }, { ...target, environmentId: null })).toThrow(/CFG-211/)
    })
})
