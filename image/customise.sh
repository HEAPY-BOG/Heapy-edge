#!/usr/bin/env bash
# Runs INSIDE the image (chroot) from image/build.sh: turns a stock Raspberry Pi OS Lite or
# Armbian minimal image into a HEAPY Edge box. Arguments: <family> <version>.
# Everything it installs is listed here so the image can be audited.
set -euo pipefail
FAMILY=${1:?family}; VERSION=${2:?version}
NODE_VERSION=${NODE_VERSION:-22.23.5}
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
log() { printf '[customise] %s\n' "$*"; }

# ---- packages ---------------------------------------------------------------------------
log "packages"
# no service may start inside the chroot
printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d; chmod +x /usr/sbin/policy-rc.d
apt-get update -q
# the overlay already holds /etc/nftables.conf: keep it when the package wants to write its own
apt-get install -y -q --no-install-recommends -o Dpkg::Options::=--force-confold \
  ca-certificates curl xz-utils jq sudo iproute2 nftables avahi-daemon network-manager \
  python3 python3-venv python3-pip minisign build-essential git cloud-guest-utils openssh-server gdisk fdisk e2fsprogs util-linux
# Not wanted on a box: Wi-Fi supplicant and Bluetooth stay installed but off.
systemctl disable wpa_supplicant.service bluetooth.service hciuart.service 2>/dev/null || true

# ---- Node (official build, checksum verified) --------------------------------------------
log "node $NODE_VERSION"
ARCH=$(dpkg --print-architecture); case "$ARCH" in arm64) NARCH=arm64;; amd64) NARCH=x64;; *) echo "unsupported arch $ARCH"; exit 1;; esac
cd /tmp
curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$NARCH.tar.xz"
curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | grep " node-v$NODE_VERSION-linux-$NARCH.tar.xz\$" | sha256sum -c - >/dev/null
rm -rf /opt/node && mkdir -p /opt/node
tar -xJf "node-v$NODE_VERSION-linux-$NARCH.tar.xz" -C /opt/node --strip-components=1
rm -f "node-v$NODE_VERSION-linux-$NARCH.tar.xz"
ln -sf /opt/node/bin/node /usr/local/bin/node

# ---- Python drivers --------------------------------------------------------------------------
log "python venv"
APP=/opt/heapy-edge/current
python3 -m venv /opt/heapy-edge/venv
/opt/heapy-edge/venv/bin/pip install -q --no-cache-dir -r "$APP/drivers/bacnet-ip/requirements.txt" -r "$APP/drivers/snmp/requirements.txt"

# ---- MS/TP router (bacnet-stack, built from the pinned tag) ------------------------------------
log "router-mstp"
( cd /tmp && BACNET_STACK_SRC=/tmp/bacnet-stack sh "$APP/tools/build-bacnet-stack.sh" >/dev/null && cp /tmp/bin/router-mstp /opt/heapy-edge/bin/router-mstp ) \
  || ( cd "$APP" && sh tools/build-bacnet-stack.sh >/dev/null && cp bin/router-mstp /opt/heapy-edge/bin/router-mstp && rm -rf bin )
rm -rf /tmp/bacnet-stack /tmp/bin
apt-get purge -y -q build-essential git; apt-get autoremove -y -q

# ---- users --------------------------------------------------------------------------------------
log "users"
# edge: runs the service, no shell. edgeadmin: the person's account for SSH, locked until the
# setup page enables SSH and sets its password.
getent group edge >/dev/null || groupadd --system edge
id edge >/dev/null 2>&1 || useradd --system -g edge -G dialout -d /var/lib/heapy-edge -s /usr/sbin/nologin edge
id edgeadmin >/dev/null 2>&1 || useradd -m -s /bin/bash -G sudo,dialout edgeadmin
passwd -l edgeadmin >/dev/null
# any account the stock image shipped with is locked too
for u in $(awk -F: '$3>=1000 && $3<65534 && $1!="edgeadmin" {print $1}' /etc/passwd); do passwd -l "$u" >/dev/null 2>&1 || true; done
passwd -l root >/dev/null || true
chown -R edge:edge /var/lib/heapy-edge /opt/heapy-edge
chmod 750 /var/lib/heapy-edge
chmod 755 /usr/local/sbin/edge-*
chown 0:0 /etc/sudoers.d /etc/sudoers.d/heapy-edge /etc/nftables.conf /usr/local/sbin/edge-* /etc/heapy-edge
chmod 440 /etc/sudoers.d/heapy-edge
visudo -cf /etc/sudoers.d/heapy-edge >/dev/null
# SSH (off until turned on from the setup page): password sign-in for the one admin account only
mkdir -p /etc/ssh/sshd_config.d
printf 'PasswordAuthentication yes\nKbdInteractiveAuthentication no\nPermitRootLogin no\nAllowUsers edgeadmin\n' > /etc/ssh/sshd_config.d/00-heapy-edge.conf
# a restart always replaces the listener and never leaves sessions without their runtime directory
mkdir -p /etc/systemd/system/ssh.service.d
printf '[Service]\nKillMode=control-group\nRuntimeDirectoryPreserve=yes\n' > /etc/systemd/system/ssh.service.d/10-heapy-edge.conf
grep -q '^Include /etc/ssh/sshd_config.d' /etc/ssh/sshd_config 2>/dev/null || sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
# The stock first-run wizards are not wanted: the HEAPY setup page does that job.
case "$FAMILY" in
  raspberrypi) systemctl disable userconfig.service 2>/dev/null || true; rm -f /boot/firmware/userconf.txt /etc/xdg/autostart/piwiz.desktop ;;
  armbian) rm -f /root/.not_logged_in_yet; systemctl disable armbian-firstrun-config.service 2>/dev/null || true ;;
  debian)
    # Debian cloud image: no root login without a password, ifupdown hands the wires to NetworkManager,
    # the USB-stick case keeps the console quiet
    passwd -l root >/dev/null || true
    printf 'auto lo\niface lo inet loopback\n' > /etc/network/interfaces
    systemctl disable networking.service 2>/dev/null || true
    apt-get purge -y -q cloud-init cloud-initramfs-growroot 2>/dev/null || true
    [ -d /etc/default ] && sed -i 's/^GRUB_TIMEOUT=.*/GRUB_TIMEOUT=1/' /etc/default/grub 2>/dev/null && update-grub >/dev/null 2>&1 || true ;;
esac

# ---- network ------------------------------------------------------------------------------------
log "network"
echo heapy-edge > /etc/hostname
sed -i 's/^127\.0\.1\.1.*/127.0.1.1\theapy-edge/' /etc/hosts; grep -q '^127.0.1.1' /etc/hosts || echo -e '127.0.1.1\theapy-edge' >> /etc/hosts
if [ -d /etc/netplan ]; then
  rm -f /etc/netplan/*.yaml
  printf 'network:\n  version: 2\n  renderer: NetworkManager\n' > /etc/netplan/10-heapy-edge.yaml
  chmod 600 /etc/netplan/10-heapy-edge.yaml
fi
# Wired interfaces get DHCP by default; the setup page writes a static address through edge-net.
mkdir -p /etc/NetworkManager/conf.d
printf '[main]\nno-auto-default=\n' > /etc/NetworkManager/conf.d/10-heapy-edge.conf
cat > /etc/NetworkManager/system-connections/bas.nmconnection <<'EOF'
[connection]
id=bas
type=ethernet
autoconnect=true
autoconnect-priority=10

[ethernet]

[ipv4]
method=auto

[ipv6]
method=disabled
EOF
chmod 600 /etc/NetworkManager/system-connections/bas.nmconnection
systemctl enable NetworkManager.service avahi-daemon.service nftables.service >/dev/null
systemctl disable ssh.service 2>/dev/null || true; systemctl disable sshd.service 2>/dev/null || true
systemctl disable systemd-networkd.service systemd-networkd-wait-online.service 2>/dev/null || true

# ---- HEAPY Edge services ----------------------------------------------------------------------------
log "services"
echo "$VERSION" > /etc/heapy-edge/version
systemctl enable heapy-edge.service heapy-edge-firstboot.service >/dev/null
# Quick start: wait at most 10 s for an address (the default is 60 s with no cable in), stop
# units within 15 s on a reboot, keep Node's compiled code between starts, and leave out
# timers a box does not need.
mkdir -p /etc/systemd/system/NetworkManager-wait-online.service.d /etc/systemd/system.conf.d /etc/systemd/system/heapy-edge.service.d
printf '[Service]\nEnvironment=NM_ONLINE_TIMEOUT=10\n' > /etc/systemd/system/NetworkManager-wait-online.service.d/10-heapy-edge.conf
printf '[Manager]\nDefaultTimeoutStopSec=15s\n' > /etc/systemd/system.conf.d/10-heapy-edge.conf
printf '[Service]\nEnvironment=NODE_COMPILE_CACHE=/var/lib/heapy-edge/.node-cache\n' > /etc/systemd/system/heapy-edge.service.d/10-speed.conf
systemctl disable man-db.timer e2scrub_all.timer ModemManager.service 2>/dev/null || true
# Journal on disk so the log survives a reboot; keep it small on an SD card.
mkdir -p /var/log/journal /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=64M\n' > /etc/systemd/journald.conf.d/heapy-edge.conf

# ---- tidy -----------------------------------------------------------------------------------------
rm -f /usr/sbin/policy-rc.d
apt-get clean; rm -rf /var/lib/apt/lists/* /tmp/* /root/.cache
rm -f /etc/machine-id /var/lib/dbus/machine-id; touch /etc/machine-id   # regenerated on first boot
log "done: HEAPY Edge $VERSION ($FAMILY, node $NODE_VERSION)"
