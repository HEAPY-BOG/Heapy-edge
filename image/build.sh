#!/usr/bin/env bash
# Builds a ready-to-flash HEAPY Edge image for one board from image/boards.json.
#
#   sudo image/build.sh <board-id> [out-dir]
#
# Host needs: curl, xz, jq, losetup, parted, e2fsprogs, qemu-user-static (binfmt), git, tar.
# Steps: fetch the stock OS image, grow the root partition by 1.5 GB, mount it, copy the
# overlay and the application in, run image/customise.sh inside the image (chroot through
# qemu), unmount, compress, write the sha256. Nothing here needs a board.
set -euo pipefail

BOARD=${1:?board id from image/boards.json}
OUT=${2:-$PWD/dist}
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
WORK=${EDGE_IMAGE_WORK:-/tmp/heapy-edge-image/$BOARD}
GROW_MB=${EDGE_IMAGE_GROW_MB:-1536}
VERSION=$(jq -r .version "$ROOT/package.json")

log() { printf '[build %s] %s\n' "$BOARD" "$*"; }
die() { log "ERROR: $*"; exit 1; }
[ "$(id -u)" = 0 ] || die "run with sudo (loop devices and chroot)"
for t in curl xz jq losetup parted resize2fs e2fsck tar; do command -v "$t" >/dev/null || die "missing $t"; done

B=$(jq -c --arg id "$BOARD" '.boards[] | select(.id==$id)' "$HERE/boards.json")
[ -n "$B" ] || die "no board $BOARD in boards.json"
FAMILY=$(jq -r .family <<<"$B"); HW=$(jq -r .hardware <<<"$B"); KIND=$(jq -r .base.kind <<<"$B")
mkdir -p "$WORK" "$OUT"

# ---- 1. where the stock image is ------------------------------------------------------
resolve_url() {
  case "$KIND" in
    rpi-os-list)
      local m; m=$(jq -r .base.match <<<"$B")
      curl -fsSL https://downloads.raspberrypi.com/os_list_imagingutility_v4.json \
        | jq -r --arg m "$m" '[.. | objects | select(.name==$m and (.url|tostring|test("arm64")))] | .[0].url';;
    armbian)
      # a redirector: the download itself follows it to whichever mirror is up
      local bd ch; bd=$(jq -r .base.board <<<"$B"); ch=$(jq -r .base.channel <<<"$B")
      echo "https://dl.armbian.com/$bd/$ch";;
    url)
      jq -r .base.url <<<"$B";;
    github-release)
      # newest release of a repository whose assets include a file matching the pattern
      local repo m auth; repo=$(jq -r .base.repo <<<"$B"); m=$(jq -r .base.match <<<"$B")
      auth=(); [ -n "${GITHUB_TOKEN:-}" ] && auth=(-H "Authorization: Bearer $GITHUB_TOKEN")
      curl -fsSL "${auth[@]}" -H 'Accept: application/vnd.github+json' "https://api.github.com/repos/$repo/releases?per_page=15" \
        | jq -r --arg m "$m" '[.[] | .assets[] | select(.name | test($m)) | .browser_download_url] | .[0]';;
    *) die "unknown base kind $KIND";;
  esac
}
URL=${EDGE_BASE_URL:-$(resolve_url)}
[ -n "$URL" ] && [ "$URL" != null ] || die "could not resolve the stock image for $BOARD"
log "stock image: $URL"
BASE="$WORK/base.img"
if [ ! -f "$BASE" ]; then
  log "downloading"
  # the Armbian redirector hands out a different mirror each time and one of them may refuse: try again
  FINAL=""
  for try in 1 2 3 4 5 6; do
    FINAL=$(curl -fL --retry 3 -o "$WORK/base.dl" -w '%{url_effective}' "$URL") && break
    FINAL=""; log "download failed (try $try), waiting"; sleep $((try * 10))
  done
  [ -n "$FINAL" ] || die "could not download $URL"
  log "got $FINAL"
  MAGIC=$(head -c 6 "$WORK/base.dl" | od -An -tx1 | tr -d ' \n')
  case "$FINAL:$MAGIC" in
    *.tar.xz:*) tar -xJf "$WORK/base.dl" -C "$WORK" --wildcards '*.raw' && mv "$WORK"/*.raw "$BASE";;
    *.xz:*|*:fd377a585a00) xz -dc "$WORK/base.dl" > "$BASE";;
    *.zip:*|*:504b0304*) unzip -p "$WORK/base.dl" '*.img' > "$BASE";;
    *.img:*) mv "$WORK/base.dl" "$BASE";;
    *) die "unknown image format: $FINAL";;
  esac
  rm -f "$WORK/base.dl"
fi

# ---- 2. grow the last partition (root) --------------------------------------------------
IMG="$WORK/heapy-edge-$VERSION-$BOARD.img"
cp --reflink=auto "$BASE" "$IMG"
truncate -s "+${GROW_MB}M" "$IMG"
# the root partition is the last one on the disk unless the board says otherwise (Debian cloud images number it 1)
LAST=$(jq -r '.root_part // empty' <<<"$B"); [ -n "$LAST" ] || LAST=$(parted -ms "$IMG" unit s print | tail -1 | cut -d: -f1)
parted -s --fix "$IMG" resizepart "$LAST" 100%
LOOP=$(losetup --show -fP "$IMG")
cleanup() {
  set +e
  for d in dev/pts dev proc sys run boot/firmware boot; do umount -l "$MNT/$d" 2>/dev/null; done
  umount -l "$MNT" 2>/dev/null
  losetup -d "$LOOP" 2>/dev/null
}
trap cleanup EXIT
ROOTP="${LOOP}p${LAST}"
e2fsck -fy "$ROOTP" >/dev/null || true
resize2fs "$ROOTP" >/dev/null
MNT="$WORK/mnt"; mkdir -p "$MNT"
mount "$ROOTP" "$MNT"
BOOTPART=$(jq -r '.boot_part // empty' <<<"$B"); [ -n "$BOOTPART" ] || { [ "$LAST" != 1 ] && BOOTPART=1 || BOOTPART=""; }
if [ -n "$BOOTPART" ]; then
  BOOTDIR=$(jq -r '.boot // "/boot"' <<<"$B")
  mkdir -p "$MNT$BOOTDIR"; mount "${LOOP}p${BOOTPART}" "$MNT$BOOTDIR" || true
fi
for d in dev proc sys run; do mount --bind "/$d" "$MNT/$d"; done
# arm64 on an x86 host: binfmt_misc runs the image's programs through qemu. With a
# fixed-binary registration (docker/setup-qemu-action) nothing more is needed; otherwise
# the interpreter must be inside the image.
ARCH=$(jq -r .arch <<<"$B")
if [ "$ARCH" = arm64 ] && [ "$(uname -m)" != aarch64 ] && [ -x /usr/bin/qemu-aarch64-static ]; then cp /usr/bin/qemu-aarch64-static "$MNT/usr/bin/"; fi
mount --bind /dev/pts "$MNT/dev/pts"

# ---- 3. put HEAPY Edge in ---------------------------------------------------------------
log "copying overlay and application $VERSION"
# the overlay comes from a git checkout owned by whoever ran it: in the image it belongs to root
cp -a --no-preserve=ownership "$HERE/overlay/." "$MNT/"
chown -R 0:0 "$MNT/etc/sudoers.d" "$MNT/etc/nftables.conf" "$MNT/etc/systemd/system/heapy-edge.service" "$MNT/etc/systemd/system/heapy-edge-firstboot.service" "$MNT"/usr/local/sbin/edge-*
mkdir -p "$MNT/etc/heapy-edge" "$MNT/var/lib/heapy-edge"
APP="$MNT/opt/heapy-edge/releases/$VERSION"
mkdir -p "$APP" "$MNT/opt/heapy-edge/bin" "$MNT/var/lib/heapy-edge"
for p in package.json core drivers web contracts tools/build-bacnet-stack.sh; do
  mkdir -p "$APP/$(dirname "$p")"; cp -a --no-preserve=ownership "$ROOT/$p" "$APP/$p"
done
ln -sfn "releases/$VERSION" "$MNT/opt/heapy-edge/current"
printf 'HEAPY_EDGE_HARDWARE=%s\nHEAPY_EDGE_BOARD=%s\nHEAPY_EDGE_FAMILY=%s\n' "$HW" "$BOARD" "$FAMILY" > "$MNT/etc/heapy-edge/board.env"
cp "$HERE/customise.sh" "$MNT/tmp/customise.sh"
[ -f "$HERE/release.pub" ] && cp "$HERE/release.pub" "$MNT/etc/heapy-edge/release.pub"
cp /etc/resolv.conf "$MNT/etc/resolv.conf.build" && mv "$MNT/etc/resolv.conf" "$MNT/etc/resolv.conf.orig" 2>/dev/null; mv "$MNT/etc/resolv.conf.build" "$MNT/etc/resolv.conf"

# ---- 4. customise inside the image ------------------------------------------------------
log "customising (chroot)"
chroot "$MNT" /bin/bash /tmp/customise.sh "$FAMILY" "$VERSION"
rm -f "$MNT/tmp/customise.sh"
[ -e "$MNT/etc/resolv.conf.orig" ] && mv -f "$MNT/etc/resolv.conf.orig" "$MNT/etc/resolv.conf"

# ---- 5. close and pack --------------------------------------------------------------------
rm -f "$MNT/usr/bin/qemu-aarch64-static"
# free space reads as zeros: a smaller download and a quicker flash
fstrim "$MNT" 2>/dev/null || true
sync
cleanup; trap - EXIT
log "compressing"
xz -T0 -6 -f "$IMG"
mv "$IMG.xz" "$OUT/"
( cd "$OUT" && sha256sum "$(basename "$IMG").xz" > "$(basename "$IMG").xz.sha256" )
log "done: $OUT/$(basename "$IMG").xz"
