// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { uncovered } from './routes.ts'

const ROUTES = [
    '/',
    '/projects',
    '/projects/$project',
    '/projects/$project/releases/new',
    '/projects/$project/releases/$id'
]

describe('the routes that no scene opens', () => {
    it('are none where an address leads to each, whatever follows it', () => {
        const addresses = [
            '/?at=1',
            '/projects#top',
            '/projects/shop',
            '/projects/shop/releases/new',
            '/projects/shop/releases/rel-1'
        ]

        expect(uncovered(ROUTES, addresses)).toEqual([])
    })

    it('are named', () => {
        expect(uncovered(ROUTES, ['/', '/projects', '/nowhere'])).toEqual([
            'no scene for the route /projects/$project',
            'no scene for the route /projects/$project/releases/new',
            'no scene for the route /projects/$project/releases/$id'
        ])
    })

    it('are not hidden by an address that another route says more of', () => {
        const addresses = ['/', '/projects', '/projects/shop', '/projects/shop/releases/new']

        expect(uncovered(ROUTES, addresses)).toEqual([
            'no scene for the route /projects/$project/releases/$id'
        ])
    })

    it('count the index of a layout and the layout as one', () => {
        expect(uncovered(['/projects', '/projects/'], ['/projects'])).toEqual([])
    })
})
