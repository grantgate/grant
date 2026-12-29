// SPDX-License-Identifier: Apache-2.0
// Every route of the dashboard has a scene. The routes are those of the router itself, which leaves itself on
// `window`, so a page that is added without one fails the run.

/** Routes that are no page of their own, each with why. */
const WITHOUT: Record<string, string> = {}

const parts = (path: string) => path.split('/').filter(Boolean)

/** How many of a route's parts are written out, or -1 where it is not the route of `address`. */
function fit(route: string, address: string) {
    const wanted = parts(route)
    const given = parts(address)
    if (wanted.length !== given.length) return -1
    if (!wanted.every((part, at) => part.startsWith('$') || part === given[at])) return -1

    return wanted.filter((part) => !part.startsWith('$')).length
}

/** The routes no address leads to, and the exceptions that name no route. */
export function uncovered(paths: string[], addresses: string[]): string[] {
    // The index of a layout and the layout itself are one address.
    const routes = [...new Set(paths.map((path) => `/${parts(path).join('/')}`))]
    const reached = new Set(
        addresses.map((address) => {
            const path = address.split(/[?#]/)[0] ?? ''
            // As the router does: of two routes that fit, the one that says more of the address.
            return routes
                .filter((route) => fit(route, path) >= 0)
                .sort((one, other) => fit(other, path) - fit(one, path))[0]
        })
    )

    return [
        ...routes
            .filter((route) => !reached.has(route) && !(route in WITHOUT))
            .map((route) => `no scene for the route ${route}`),
        ...Object.keys(WITHOUT)
            .filter((route) => !routes.includes(route))
            .map((route) => `WITHOUT names ${route}, which is no route`)
    ]
}
