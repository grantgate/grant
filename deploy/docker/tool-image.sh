#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Prints the pinned image of a tool named in tools.Dockerfile. Usage: deploy/docker/tool-image.sh trivy
set -euo pipefail

name=${1:?usage: tool-image.sh NAME}
image=$(sed -n "s/^FROM \([^ ]*@sha256:[0-9a-f]\{64\}\) AS $name\$/\1/p" "$(dirname "$0")/tools.Dockerfile")
[[ -n $image ]] || { echo "tool-image: tools.Dockerfile pins no image for \`$name\`" >&2; exit 1; }
echo "$image"
