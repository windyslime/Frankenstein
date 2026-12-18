#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
rev=66f92766bba642462d4bbe5479e83f91f9211862
mkdir -p .swe-pro/scale
(
  cd .swe-pro
  if [ ! -f scale/v2/SHA256SUMS ]; then
    curl -fsSL --retry 3 --retry-all-errors "https://codeload.github.com/scaleapi/SWE-bench_Pro-os/tar.gz/$rev" -o pro.tar.gz
    tar -xzf pro.tar.gz -C scale --strip-components=1 "SWE-bench_Pro-os-$rev/v2"
  fi
  if [ ! -x package/bin/node ]; then
    npm pack --ignore-scripts node-linux-x64@22.22.0
    tar -xzf node-linux-x64-22.22.0.tgz package/bin/node
  fi
  echo '1bec56ef7cfa9a76f3e0b7c0a87f220eb73f23102b9c0b4c7529a3f7c3ce7c31  package/bin/node' | shasum -a 256 -c -
)
pnpm swe-pro check
(cd .swe-pro/scale/v2 && shasum -a 256 -c SHA256SUMS > ../../verified.log)
docker version --format '{{.Server.Version}}'
