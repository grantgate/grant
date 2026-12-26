#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Fails where an image has a critical vulnerability, unless trivyignore.yaml beside this script lets it
# through for now. Two scanners read the image: Trivy for what the distribution and npm installed, where there
# is a fix; and Grype for everything else, above all the `node` binary, which the base image unpacks outside
# any package and Trivy does not see. Grype's fail with or without a recorded fix: NVD often records only the
# last version affected, which Grype counts as no fix. What is built into a binary, such as the libraries
# inside `node`, is covered only by the advisories of the binary itself. With a file name, it also writes the
# image's SBOM there (SPDX JSON). The tools get the image as a file: no Docker socket and no credential.
# Usage: deploy/docker/scan-image.sh IMAGE [SBOM_FILE]
set -euo pipefail

image=${1:?usage: scan-image.sh IMAGE [SBOM_FILE]}
sbom=${2:-}
here=$(cd "$(dirname "$0")" && pwd)
trivy=$("$here/tool-image.sh" trivy)
grype=$("$here/tool-image.sh" grype)
syft=$("$here/tool-image.sh" syft)
exceptions="$here/trivyignore.yaml"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Trivy honours for ever an entry that names no day, and YAML has many ways to write an entry. So the file has
# one form only, that of the example at its top, and any other line is refused. Grype takes no dates, so the
# same reading writes down for it the entries whose day is still to come, as Trivy reads them.
LC_ALL=C awk -v today="$(date -u +%F)" '
    function refuse(why) {
        printf "scan-image: %s, line %d: %s\n", FILENAME, FNR ? FNR : 1, why > "/dev/stderr"
        bad = 1
        exit 1
    }
    /[^ -~]/ { refuse("a tab, a carriage return or another character that is not printable ASCII") }
    /^ *(#.*)?$/ { next }
    !top {
        if ($0 !~ /^vulnerabilities:( \[\])?$/) refuse("expected `vulnerabilities:` or `vulnerabilities: []`")
        top = 1
        none = /\[\]$/
        next
    }
    none { refuse("nothing may follow `vulnerabilities: []`") }
    want == 0 && /^    - id: [A-Za-z0-9][A-Za-z0-9._-]*$/ { id = $3; want = 1; entries++; next }
    want == 1 && /^      statement: [A-Za-z0-9].*$/ { want = 2; next }
    want == 2 && /^      expired_at: [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ {
        if ($2 > today) print "    - vulnerability: " id
        want = 0
        next
    }
    want == 0 { refuse("expected `    - id: <id>`") }
    want == 1 { refuse("expected `      statement: <why>`") }
    want == 2 { refuse("expected `      expired_at: <YYYY-MM-DD>`") }
    END {
        if (bad) exit 1
        if (!top) refuse("there is no `vulnerabilities:` line")
        if (want) refuse("the last entry is not complete: it needs `id`, `statement` and `expired_at`")
        if (!none && !entries) refuse("there is no entry: write `vulnerabilities: []`")
    }
' "$exceptions" >"$work/accepted"
{
    echo 'ignore:'
    # What Trivy reads is left to Trivy: one finding, one entry.
    echo '    - package: { type: deb }'
    echo '    - package: { type: npm }'
    cat "$work/accepted"
} >"$work/grype.yaml"

# By its id: the classic image store of Docker does not save by a digest.
id=$(docker image inspect --format '{{.Id}}' "$image")
docker save "$id" --output "$work/image.tar"
# Both always run, so that one run says all there is.
found=0
docker run --rm -v "$work/image.tar:/image.tar:ro" -v "$exceptions:/trivyignore.yaml:ro" \
    "$trivy" image --input /image.tar --scanners vuln --severity CRITICAL --ignore-unfixed --exit-code 1 \
    --ignorefile /trivyignore.yaml --show-suppressed --no-progress --disable-telemetry --skip-version-check ||
    found=1
sed 's/^    - vulnerability: /scan-image: Grype is told to let through /' "$work/accepted"
docker run --rm -e GRYPE_CHECK_FOR_APP_UPDATE=false -v "$work/image.tar:/image.tar:ro" \
    -v "$work/grype.yaml:/grype.yaml:ro" "$grype" docker-archive:/image.tar --config /grype.yaml \
    --fail-on critical --quiet || found=1
[[ $found == 0 ]] || exit 1

if [[ -n $sbom ]]; then
    named=(--source-name "${image%@*}")
    [[ $image != *@* ]] || named+=(--source-version "${image#*@}")
    docker run --rm -e SYFT_CHECK_FOR_APP_UPDATE=false -v "$work/image.tar:/image.tar:ro" "$syft" \
        scan docker-archive:/image.tar --output spdx-json "${named[@]}" >"$sbom"
fi
