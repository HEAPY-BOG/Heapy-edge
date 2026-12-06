#!/usr/bin/env bash
# Boots a built HEAPY Edge image without a board and drives it like a person would.
#   sudo tests/boot_check.sh <heapy-edge-<ver>-<board>.img.xz>
# x86 images boot in QEMU (UEFI, virtio disk and network, user-mode NAT with port forwards);
# arm64 images boot their root file system in a systemd-nspawn container on an arm64 host,
# which runs the same systemd, services, helpers and firewall minus the board's kernel and
# boot loader. Then tests/boot_drive.js sets the password, reads the System page,
# turns SSH on and checks units, firewall, sudo and the updater from inside. The x86 run ends
# by installing the box onto a second, smaller drive and starting from that drive alone.
set -euo pipefail
IMG=${1:?image file (.img.xz or .img)}
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${BOOT_WORK:-/tmp/heapy-edge-boot}
PORT_WEB=${PORT_WEB:-18770}; PORT_SSH=${PORT_SSH:-12222}
TIMEOUT_S=${BOOT_TIMEOUT_S:-900}
log() { printf '[boot] %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
mkdir -p "$WORK"
RAW="$WORK/disk.img"
case "$IMG" in *.xz) log "decompressing"; xz -dc "$IMG" > "$RAW";; *) cp --reflink=auto "$IMG" "$RAW";; esac
# a little room for the file system to grow on first boot
truncate -s 8G "$RAW"
ARCH=amd64; case "$(basename "$IMG")" in *-x86*) ARCH=amd64;; *) ARCH=arm64;; esac
PIDS=()
# A stand-in release server for the update test: a good release built from this checkout
# (version 9.9.9), a broken one (9.9.8, core/main.js does not parse) and a good one left
# unsigned (9.9.7), served to the VM.
REL="$WORK/rel"; rm -rf "$REL"; mkdir -p "$REL/api"
ROOT=$(cd "$HERE/.." && pwd)
for v in 9.9.9 9.9.8 9.9.7; do
  st="$WORK/stage-$v"; rm -rf "$st"; mkdir -p "$st/heapy-edge-$v" "$REL/dl/v$v"
  cp -a "$ROOT/package.json" "$ROOT/core" "$ROOT/drivers" "$ROOT/web" "$ROOT/contracts" "$ROOT/tools" "$st/heapy-edge-$v/"
  sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"$v\"/" "$st/heapy-edge-$v/package.json"
  [ "$v" = 9.9.8 ] && echo "this is not javascript (" >> "$st/heapy-edge-$v/core/main.js"
  tar -C "$st" -cJf "$REL/dl/v$v/heapy-edge-$v.tar.xz" "heapy-edge-$v"
  ( cd "$REL/dl/v$v" && sha256sum "heapy-edge-$v.tar.xz" > "heapy-edge-$v.tar.xz.sha256" )
done
printf '{"tag_name":"v9.9.9"}' > "$REL/api/latest"
# a throwaway release key: 9.9.9 is signed with it, 9.9.7 (a good release) is left unsigned
BOOT_SIG=0
if command -v minisign >/dev/null; then
  rm -f "$WORK/test.key" "$REL/test.pub"
  if minisign -G -W -p "$REL/test.pub" -s "$WORK/test.key" >/dev/null 2>&1 && minisign -S -s "$WORK/test.key" -m "$REL/dl/v9.9.9/heapy-edge-9.9.9.tar.xz" >/dev/null 2>&1; then BOOT_SIG=1; fi
fi
PORT_REL=${PORT_REL:-18999}
( cd "$REL" && python3 -m http.server "$PORT_REL" --bind 0.0.0.0 >/dev/null 2>&1 ) &
PIDS+=($!)
cleanup() { set +e; for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null; done; sleep 2; machinectl terminate edge 2>/dev/null; umount -l "$WORK/root" 2>/dev/null; losetup -D 2>/dev/null; iptables -t nat -D POSTROUTING -s 10.77.0.0/24 ! -d 10.77.0.0/24 -j MASQUERADE 2>/dev/null; }
trap cleanup EXIT

if [ "$ARCH" = amd64 ]; then
  command -v qemu-system-x86_64 >/dev/null || { echo "needs qemu-system-x86_64 and ovmf"; exit 1; }
  CODE=""; for f in /usr/share/OVMF/OVMF_CODE_4M.fd /usr/share/OVMF/OVMF_CODE.fd; do [ -f "$f" ] && { CODE=$f; break; }; done
  VARS=""; for f in /usr/share/OVMF/OVMF_VARS_4M.fd /usr/share/OVMF/OVMF_VARS.fd; do [ -f "$f" ] && { VARS=$f; break; }; done
  [ -n "$CODE" ] && [ -n "$VARS" ] || { echo "no OVMF firmware found in /usr/share/OVMF"; exit 1; }
  cp "$VARS" "$WORK/vars.fd"
  ACCEL=tcg; [ -w /dev/kvm ] && ACCEL=kvm
  log "qemu x86-64 ($ACCEL), web on 127.0.0.1:$PORT_WEB, ssh on 127.0.0.1:$PORT_SSH"
  # a second, empty drive, smaller than the "stick", for the install-to-drive test
  rm -f "$WORK/disk2.img"; truncate -s 6G "$WORK/disk2.img"; export BOOT_INSTALL=/dev/vdb
  qemu-system-x86_64 -machine q35,accel=$ACCEL -cpu max -smp 2 -m 2048 \
    -drive if=pflash,format=raw,readonly=on,file="$CODE" -drive if=pflash,format=raw,file="$WORK/vars.fd" \
    -drive file="$RAW",format=raw,if=virtio -drive file="$WORK/disk2.img",format=raw,if=virtio \
    -netdev user,id=n0,hostfwd=tcp:127.0.0.1:$PORT_WEB-:8770,hostfwd=tcp:127.0.0.1:$PORT_SSH-:22 -device virtio-net-pci,netdev=n0 \
    -display none -serial file:"$WORK/serial.log" -monitor none > "$WORK/qemu.log" 2>&1 &
  QPID=$!; PIDS+=($QPID)
  MODE=qemu
else
  command -v systemd-nspawn >/dev/null || { echo "needs systemd-container"; exit 1; }
  [ "$(uname -m)" = aarch64 ] || ls /proc/sys/fs/binfmt_misc | grep -q aarch64 || { echo "needs an arm64 host or arm64 binfmt"; exit 1; }
  [ "$(uname -m)" = aarch64 ] || log "note: under qemu-user emulation systemd's sandboxed units do not start; use an arm64 host"
  LOOP=$(losetup --show -fP "$RAW")
  LAST=$(for p in "${LOOP}p"*; do echo "$p"; done | sort -V | tail -1)
  mkdir -p "$WORK/root"; mount "$LAST" "$WORK/root"
  [ -x /usr/bin/qemu-aarch64-static ] && cp /usr/bin/qemu-aarch64-static "$WORK/root/usr/bin/" || true
  # The container gets a veth pair: host side 10.77.0.1, container side 10.77.0.2 set from outside
  # (NetworkManager's wired profile does not take a container's veth), NAT to the internet.
  rm -f "$WORK/root/etc/resolv.conf"; echo "nameserver 8.8.8.8" > "$WORK/root/etc/resolv.conf"
  # test only: the container's address is set from outside, so NetworkManager must leave DNS alone
  mkdir -p "$WORK/root/etc/NetworkManager/conf.d"; printf '[main]\ndns=none\n' > "$WORK/root/etc/NetworkManager/conf.d/99-boot-test.conf"
  VE=ve-edge
  log "nspawn arm64, container at 10.77.0.2 (web 8770, ssh 22)"
  systemd-nspawn -D "$WORK/root" --boot --machine=edge --network-veth --resolv-conf=off \
    --capability=CAP_NET_ADMIN,CAP_NET_RAW --console=pipe \
    > "$WORK/nspawn.log" 2>&1 &
  PIDS+=($!)
  for i in $(seq 1 120); do ip link show "$VE" >/dev/null 2>&1 && machinectl show edge -p Leader --value >/dev/null 2>&1 && break; sleep 1; done
  ip link show "$VE" >/dev/null 2>&1 || { log "no $VE interface appeared"; tail -n 20 "$WORK/nspawn.log"; exit 1; }
  ip addr add 10.77.0.1/24 dev "$VE" 2>/dev/null || true; ip link set "$VE" up
  LEADER=$(machinectl show edge -p Leader --value)
  nsenter -t "$LEADER" -n sh -c 'ip link set host0 up; ip addr add 10.77.0.2/24 dev host0; ip route add default via 10.77.0.1' || log "could not set the container address"
  sysctl -qw net.ipv4.ip_forward=1
  iptables -t nat -A POSTROUTING -s 10.77.0.0/24 ! -d 10.77.0.0/24 -j MASQUERADE 2>/dev/null || true
  iptables -I FORWARD -s 10.77.0.0/24 -j ACCEPT 2>/dev/null || true; iptables -I FORWARD -d 10.77.0.0/24 -j ACCEPT 2>/dev/null || true
  PORT_WEB=8770; PORT_SSH=22; BOOT_HOST=10.77.0.2
  MODE=nspawn
fi

log "waiting up to ${TIMEOUT_S}s for the setup page"
end=$((SECONDS + TIMEOUT_S))
BOOT_HOST=${BOOT_HOST:-127.0.0.1}
until curl -fsS --max-time 3 "http://$BOOT_HOST:$PORT_WEB/api/session" >/dev/null 2>&1; do
  [ $SECONDS -lt $end ] || {
    log "no setup page after ${TIMEOUT_S}s"
    for f in "$WORK"/*.log; do echo "--- $f"; tail -n 60 "$f"; done
    if [ "$MODE" = nspawn ]; then
      echo "--- units in the container"; systemctl -M edge --no-pager --failed 2>&1 | head -20; systemctl -M edge --no-pager status heapy-edge heapy-edge-firstboot 2>&1 | tail -n 40
      echo "--- journal"; journalctl -M edge --no-pager -n 60 2>&1 | cut -c1-220
    fi
    exit 1; }
  sleep 5
done
log "setup page is up after $((SECONDS))s"
# from inside the VM the host is 10.0.2.2 (QEMU user networking); the container's host is 10.77.0.1
REL_HOST=10.0.2.2; [ "$MODE" = nspawn ] && REL_HOST=10.77.0.1
BOOT_MODE=$MODE BOOT_URL="http://$BOOT_HOST:$PORT_WEB" BOOT_SSH_HOST=$BOOT_HOST BOOT_SSH_PORT=$PORT_SSH BOOT_REL="http://$REL_HOST:$PORT_REL" BOOT_SIG=$BOOT_SIG node --no-warnings "$HERE/boot_drive.js"
if [ "$MODE" = qemu ]; then
  # The box installed itself on the second drive. Take the "stick" away and start from that drive alone.
  log "starting from the installed drive alone"
  kill "$QPID" 2>/dev/null; for i in $(seq 1 20); do kill -0 "$QPID" 2>/dev/null || break; sleep 1; done
  cp "$VARS" "$WORK/vars2.fd"
  qemu-system-x86_64 -machine q35,accel=$ACCEL -cpu max -smp 2 -m 2048 \
    -drive if=pflash,format=raw,readonly=on,file="$CODE" -drive if=pflash,format=raw,file="$WORK/vars2.fd" \
    -drive file="$WORK/disk2.img",format=raw,if=virtio \
    -netdev user,id=n0,hostfwd=tcp:127.0.0.1:$PORT_WEB-:8770,hostfwd=tcp:127.0.0.1:$PORT_SSH-:22 -device virtio-net-pci,netdev=n0 \
    -display none -serial file:"$WORK/serial2.log" -monitor none > "$WORK/qemu2.log" 2>&1 &
  PIDS+=($!)
  t0=$SECONDS; end=$((SECONDS + 600))
  until curl -fsS --max-time 3 "http://$BOOT_HOST:$PORT_WEB/api/session" >/dev/null 2>&1; do
    [ $SECONDS -lt $end ] || { log "the installed drive did not bring up the setup page"; tail -n 80 "$WORK/serial2.log"; exit 1; }
    sleep 3
  done
  log "installed drive: setup page is up after $((SECONDS - t0))s"
  BOOT_PHASE=installed BOOT_MODE=$MODE BOOT_URL="http://$BOOT_HOST:$PORT_WEB" BOOT_SSH_HOST=$BOOT_HOST BOOT_SSH_PORT=$PORT_SSH node --no-warnings "$HERE/boot_drive.js"
fi
log "PASS"
