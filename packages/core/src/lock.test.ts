// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { runLocks } from './lock.ts'

const target = { projectId: 'p1', actionId: 'ota', releaseId: 'r1', environmentId: 'production' }

describe('runLocks', () => {
    it('makes actions in one group collide on the same release', () => {
        const ota = runLocks({ scope: 'release', group: 'ship' }, target)
        const native = runLocks({ scope: 'release', group: 'ship' }, { ...target, actionId: 'native' })

        expect(ota.lockKey).toBe('p=p1|g=ship|r=r1')
        expect(native.lockKey).toBe(ota.lockKey)
    })

    it('separates environments for release_environment and defaults the group to the action', () => {
        expect(runLocks({ scope: 'release_environment' }, target).lockKey).toBe(
            'p=p1|a=ota|r=r1|e=production'
        )
        expect(
            runLocks({ scope: 'release_environment' }, { ...target, environmentId: 'staging' }).lockKey
        ).toBe('p=p1|a=ota|r=r1|e=staging')
    })

    it('takes the environment exclusively for scope environment, ignoring the group', () => {
        expect(runLocks({ scope: 'environment', group: 'ship' }, target)).toEqual({
            lockKey: 'p=p1|e=production',
            envKey: 'p=p1|e=production',
            envExclusive: true
        })
    })

    it('takes the environment shared for other locked scopes', () => {
        expect(runLocks({ scope: 'release_environment' }, target)).toMatchObject({
            envKey: 'p=p1|e=production',
            envExclusive: false
        })
        expect(runLocks({ scope: 'release' }, { ...target, environmentId: null }).envKey).toBeNull()
    })

    it('takes no lock at all for scope none', () => {
        expect(runLocks({ scope: 'none' }, target)).toEqual({
            lockKey: null,
            envKey: null,
            envExclusive: false
        })
    })

    it('cannot be confused by separators or look-alike names', () => {
        const named = runLocks({ scope: 'release', group: 'a=ota' }, target).lockKey
        const byAction = runLocks({ scope: 'release' }, target).lockKey
        const dashEnv = runLocks({ scope: 'release_environment' }, { ...target, environmentId: '-' }).lockKey
        const noEnv = runLocks({ scope: 'release_environment' }, { ...target, environmentId: null }).lockKey
        const colon = runLocks({ scope: 'release', group: 'x|r=r1' }, { ...target, releaseId: 'r2' }).lockKey

        expect(named).not.toBe(byAction)
        expect(dashEnv).not.toBe(noEnv)
        expect(colon).not.toBe(runLocks({ scope: 'release', group: 'x' }, target).lockKey)
    })

    it('refuses an environment lock without an environment', () => {
        expect(() => runLocks({ scope: 'environment' }, { ...target, environmentId: null })).toThrow(
            /CFG-211/
        )
    })
})
