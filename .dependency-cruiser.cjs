// SPDX-License-Identifier: Apache-2.0
// Package boundaries from .plan/09 §5.2.
//
// This cruises the compiled JavaScript in dist, not src: dependency-cruiser cannot read TypeScript 7.0
// sources (it needs the compiler API that 7.0 dropped and 7.1 restores). tsc keeps every import
// specifier as written, so dist has exactly the same edges. Run `pnpm build` first. When TypeScript
// 7.1 lands, point it back at src.

/** Matches a workspace package by import specifier or by its resolved path. */
const pkg = (names) => `^@grantgate/(${names})(/|$)|^packages/(${names})/`

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
    forbidden: [
        {
            name: 'pure-packages-no-node',
            comment:
                'config-model, expression, card-model and words must also run in the browser and on Workers.',
            severity: 'error',
            from: { path: '^packages/(config-model|expression|card-model|words)/(src|dist)/' },
            to: { dependencyTypes: ['core'] }
        },
        {
            name: 'pure-packages-no-adapters',
            severity: 'error',
            from: { path: '^packages/(config-model|expression|card-model|words)/(src|dist)/' },
            to: { path: pkg('core|db|auth|ui|sdk|cli|connector-[^/]+') }
        },
        {
            name: 'core-only-through-ports',
            comment: 'core reaches the database, auth and connectors only through port interfaces.',
            severity: 'error',
            from: { path: '^packages/core/(src|dist)/' },
            to: { path: `${pkg('db|auth|ui|sdk|cli|connector-[^/]+')}|^node:` }
        },
        {
            name: 'core-no-node',
            severity: 'error',
            from: { path: '^packages/core/(src|dist)/' },
            to: { dependencyTypes: ['core'] }
        },
        {
            name: 'connectors-only-sdk',
            comment: 'A connector uses connector-sdk and card-model, never core, db or auth.',
            severity: 'error',
            from: { path: '^packages/connector-(?!sdk/)[^/]+/(src|dist)/' },
            to: { path: pkg('core|db|auth|ui') }
        },
        {
            name: 'connector-sdk-no-node',
            comment:
                'Connectors run on Workers: only connector-sdk/node (the Node edition transport) uses Node APIs.',
            severity: 'error',
            from: { path: '^packages/connector-sdk/(src|dist)/(?!node/)' },
            to: { dependencyTypes: ['core'] }
        },
        {
            name: 'connectors-no-node-transport',
            comment: 'The composition root picks the transport; a connector only ever sees ctx.http.',
            severity: 'error',
            from: { path: '^packages/connector-(?!sdk/)[^/]+/(src|dist)/' },
            to: { path: '^@grantgate/connector-sdk/node|^packages/connector-sdk/(src|dist)/node/' }
        },
        {
            name: 'ui-no-server-side',
            severity: 'error',
            from: { path: '^packages/ui/(src|dist)/' },
            to: { path: pkg('core|db|auth|connector-[^/]+') }
        },
        {
            name: 'db-workers-entry-no-node',
            comment:
                '@grantgate/db/d1 runs on Workers: no Node APIs, native drivers or the Node entry (10 §21).',
            severity: 'error',
            from: {
                path: '^packages/db/(src|dist)/(d1|sqlite-[a-z-]*store|config-store|store|schema/)'
            },
            to: { dependencyTypes: ['core'] }
        },
        {
            name: 'db-workers-entry-no-drivers',
            severity: 'error',
            from: {
                path: '^packages/db/(src|dist)/(d1|sqlite-[a-z-]*store|config-store|store|schema/)'
            },
            to: { path: '(^|/)(better-sqlite3|pg)(/|$)|^packages/db/(src|dist)/open\\.' }
        },
        {
            name: 'templates-only-server',
            comment: 'The built-in project templates are read by the server alone.',
            severity: 'error',
            from: { pathNot: '^(apps/server|templates)/' },
            to: { path: '^@grantgate/templates(/|$)|^templates/' }
        },
        {
            name: 'templates-are-data',
            comment: 'A template is a file that is read: the package takes nothing from anywhere else.',
            severity: 'error',
            from: { path: '^templates/' },
            to: { pathNot: '^templates/' }
        },
        {
            name: 'no-circular',
            severity: 'error',
            from: {},
            to: { circular: true }
        }
    ],
    options: {
        doNotFollow: { path: 'node_modules' },
        exclude: { path: '(^|/)(coverage|\\.astro)/|\\.d\\.ts$|\\.map$' },
        combinedDependencies: true,
        preserveSymlinks: false
    }
}
