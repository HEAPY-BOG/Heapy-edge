#!/usr/bin/env bash
# Signs a published HEAPY Edge release from the machine that holds the release key, so the
# secret key never has to live on GitHub.
#   GH_TOKEN=<token with contents write> tools/sign_release.sh <version> [key-dir]
# key-dir (default ~/.heapy/heapy-edge-release) holds minisign.key and minisign.key.password.
# Downloads heapy-edge-<version>.tar.xz from the release, checks it against the release's
# sha256, signs it, checks the signature against image/release.pub and uploads the .minisig.
# Boxes that carry image/release.pub install a release only when this signature verifies.
set -euo pipefail
V=${1:?version, e.g. 0.8.1}; V=${V#v}
KEYS=${2:-$HOME/.heapy/heapy-edge-release}
REPO=${EDGE_REPO:-HEAPY-BOG/Heapy-edge}
MS=${MINISIGN:-minisign}
HERE=$(cd "$(dirname "$0")/.." && pwd)
: "${GH_TOKEN:?set GH_TOKEN}"
api() { curl -fsSL -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" "$@"; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
F=heapy-edge-$V.tar.xz
REL=$(api "https://api.github.com/repos/$REPO/releases/tags/v$V")
id=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"$REL")
asset() { python3 -c 'import json,sys; n=sys.argv[1]; print(next((str(a["id"]) for a in json.load(sys.stdin)["assets"] if a["name"]==n), ""))' "$1" <<<"$REL"; }
get() { curl -fsSL -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/octet-stream" -o "$T/$1" "https://api.github.com/repos/$REPO/releases/assets/$(asset "$1")"; }
get "$F"; get "$F.sha256"
( cd "$T" && sha256sum -c --quiet "$F.sha256" )
"$MS" -S -s "$KEYS/minisign.key" -m "$T/$F" -t "HEAPY Edge $V" < "$KEYS/minisign.key.password" >/dev/null
"$MS" -Vq -p "$HERE/image/release.pub" -m "$T/$F"
old=$(asset "$F.minisig"); [ -z "$old" ] || api -X DELETE "https://api.github.com/repos/$REPO/releases/assets/$old" >/dev/null
curl -fsS -X POST -H "Authorization: Bearer $GH_TOKEN" -H "Content-Type: application/octet-stream" --data-binary @"$T/$F.minisig" \
  "https://uploads.github.com/repos/$REPO/releases/$id/assets?name=$F.minisig" >/dev/null
echo "signed and uploaded $F.minisig for v$V"
