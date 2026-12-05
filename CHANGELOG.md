# Changelog

Release notes start here.

## 0.8.0
5 December 2026. x86-64 mini-PC image (`x86` in `image/boards.json`, Debian 13 base, UEFI): write it to a USB stick, boot the mini-PC from it, then System → Install to this computer's drive copies it onto the internal SSD (`edge-sys disks`, `edge-sys install`, `edge-install-now`); or write it straight to the drive. Three tests that run the shipped product without a board: `tests/boot_check.sh` boots an image (x86 in QEMU with UEFI; the Raspberry Pi image's root file system in a systemd-nspawn container through qemu-user) and `tests/boot_drive.js` walks it through first boot, the System page, SSH, units, firewall, sudo limits, the updater and a reboot; `tests/containers_check.js` runs the published box and cloud containers together (pair, check-in, command, settings); the Boot test workflow runs both after every Flash images build of a tag.

## 0.7.0
5 December 2026. Network scan (`core/netscan.js`): the box sweeps its own subnets (or the ones given) and asks every address for BACnet (Who-Is), SNMP (sysDescr), Modbus (502), Niagara (Fox ports, web server), oBIX (`/obix/`), Haystack (`/api/about`) and plain web pages, plus presence from the ARP table; reads only, no raw sockets. Setup page: Network tab with the host list and Add-as buttons that pre-fill a Modbus, SNMP, Haystack or oBIX connection; HEAPY Edge Cloud: Network tab per box and a `netscan` command, the host list arrives at the next check-in. `tests/netscan_check.js` (4 checks, stand-in devices on loopback) joins the selftest.

## 0.6.0
4 December 2026. Ready-to-flash images (`image/`): one per board family in `image/boards.json` (Raspberry Pi 4B/5/CM4/CM5 on Raspberry Pi OS Lite 64-bit; Orange Pi 5/5 Plus/3B/Zero 3 and Radxa ROCK 5B/5A/ZERO 3E on Armbian), built by `image/build.sh` locally or by the Flash images workflow, listed for Raspberry Pi Imager by `tools/make_os_list.js`. On the image: first boot names the box and makes fresh keys; the service runs as user `edge` under systemd; an outbound-only `nftables` firewall; `edge-net` (DHCP or fixed address, hostname), `edge-sys` (box facts, SSH on/off, reboot) and `edge-update` (signed releases from GitHub, health check, rollback). The setup page gains a System page and a setting-up card; the cloud can send `update` and `reboot`. `core/system.js` drives the helpers and reports "not available" anywhere else. `tests/image_check.js` (4 checks) joins the selftest.

## 0.5.0
4 December 2026. HEAPY Edge Cloud: the central service boxes report to (`cloud/`). Pairing codes, readings intake with duplicate protection, check-in with settings and commands going back to the box, fleet pages in the HEAPY brand (sites, boxes, devices, points, trends, CSV), API keys for HEAPY Atlas, a fleet-wide AI assistant with the same sign-in as a box, audit log, Docker image and an example reverse proxy. The box sends `X-HEAPY-ATLAS: 1`, runs cloud commands (scan, restart a driver, send its log, upload now) and takes labels and notes from the cloud. `tests/cloud_check.js` proves it end to end with a real box.

## 0.4.0
4 December 2026. AI assistants on the box; every driver built and soak-proven on 3 December 2026.
