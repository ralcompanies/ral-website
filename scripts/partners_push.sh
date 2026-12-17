#!/usr/bin/env bash
# Uploads a local folder to the private partner bucket on Cloudflare R2.
# Partner files never go in this repo (it is public). See docs/PARTNERS.md.
#
#   scripts/partners_push.sh <local-folder> [bucket]
#
# The folder mirrors the bucket: _partners.json at the top, one folder per
# project (crozet-va/master-plan/index.html, ...). Needs CLOUDFLARE_API_TOKEN
# and CLOUDFLARE_ACCOUNT_ID with R2 edit rights.
set -euo pipefail
src="${1:?usage: scripts/partners_push.sh <local-folder> [bucket]}"
bucket="${2:-ral-partners}"
cd "$src"
if [ -f _partners.json ]; then python3 -m json.tool _partners.json > /dev/null; fi
find . -type f ! -name '.*' | sed 's#^\./##' | sort | while read -r key; do
  echo "-> $bucket/$key"
  npx --yes wrangler r2 object put "$bucket/$key" --file "$key" --remote > /dev/null
done
