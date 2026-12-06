<p align="center"><img src="docs/assets/readme-banner.png" alt="HEAPY Building Optimization: HEAPY Edge" width="100%"></p>

<p align="center">
<img src="https://img.shields.io/badge/version-0.5.0-015de4?style=flat-square" alt="version 0.5.0">
<img src="https://img.shields.io/badge/Node.js-22.13%2B-015de4?style=flat-square" alt="Node.js 22.13+">
<img src="https://img.shields.io/badge/BAS-read--only-015de4?style=flat-square" alt="read-only to the BAS">
<img src="https://img.shields.io/badge/protocols-BACnet%20%C2%B7%20Modbus%20%C2%B7%20SNMP%20%C2%B7%20Haystack%20%C2%B7%20oBIX-4d4d4d?style=flat-square" alt="protocols: BACnet, Modbus, SNMP, Haystack, oBIX">
</p>

HEAPY Edge is HEAPY's own site data collector: a **site box** on the client's BAS network finds the devices, reads their points on a schedule, keeps the readings in a local buffer and sends them over outbound HTTPS only to **HEAPY Edge Cloud**, the central service where every box is watched and managed and where HEAPY Atlas, programs and AI assistants read the data. Read-only to the BAS: it never writes to a device.

Plan: `docs/HEAPY Edge - Project Plan.html` (HEAPY Data Collection project).

## Status

| Piece | State |
|---|---|
| The site box program | Version 0.9.0 |
| Network scan: every host on the BAS subnets by protocol, with Add-as shortcuts | Done (`tests/netscan_check.js`) |
| HEAPY Edge Cloud (`cloud/`): pairing, intake, fleet pages, remote settings and commands, API keys, AI assistants | Built and tested against a real box (`tests/cloud_check.js`); host not chosen yet |
| Drivers: BACnet/IP, BACnet MS/TP, Modbus, SNMP, Haystack, oBIX | Each passed its fault suite and 24-hour soak (3 December 2026; see Test) |
| Ready-to-flash images (`image/`): Raspberry Pi 4B/5/CM, Orange Pi, Radxa; first-boot setup, outbound-only firewall, signed updates with rollback | Built; `tests/image_check.js` proves the pieces without a board; the first real box is the next step |
| Local setup page in the HEAPY brand (with a System page on the image) | Done |
| Read only to the BAS | Built in: it never writes to a device |

## Layout

| Folder | What it is |
|---|---|
| `core/` | Node 22.13+ program, no npm packages: settings, driver host, scanner, network scan (`netscan.js`), poll scheduler, SQLite buffer, uploader, pairing/check-in, local setup page, system control on the image (`system.js`) |
| `drivers/bacnet-ip/` | BACnet/IP driver (Python 3, BACpypes3, BSD licence). Also reaches MS/TP and other trunks through BACnet routers |
| `drivers/bacnet-mstp/` | BACnet MS/TP straight on an RS-485 trunk: listens first (baud, addresses in use), joins on a free MAC through bacnet-stack's `router-mstp` in a private network inside the box |
| `drivers/modbus/` | Modbus TCP, TCP-to-RS-485 gateways, RTU on a serial port and RTU over TCP. Own framing (no library); register templates, all common types and word orders |
| `drivers/snmp/` | SNMP v1, v2c and v3 (auth + privacy), pysnmp; built-in UPS-MIB template, optional subtree listing |
| `drivers/haystack/` | Project Haystack servers (SkySpark, Niagara nHaystack, …): SCRAM-SHA-256 / basic / no login, JSON v3 and v4 |
| `drivers/obix/` | Niagara stations and other oBIX servers: browses the station, reads points in batches |
| `drivers/common/` | Shared pieces for Python drivers: JSON-lines protocol, rate limiter, HTTPS client with certificate pinning |
| `contracts/` | The fixed contracts: `driver-protocol.json` (core ↔ driver) and `upload-api.json` (box ↔ HEAPY Edge Cloud) |
| `web/` | Setup page (HEAPY brand) served on port 8770 |
| `cloud/` | HEAPY Edge Cloud: `server.js` (box API, fleet API, pages), `store.js` (SQLite), `assist.js` (fleet-wide MCP), `ui/app.src.html` (page source; built into `static/app.html` with the brand script), `Dockerfile`, `docker-compose.yml`, `Caddyfile.example` |
| `sim/` | Simulated sites with fault injection: BACnet/IP (`bacnet_sim.py`), MS/TP trunk on a virtual RS-485 bus (`mstp_site.py`, `rs485_bus.py`), Modbus (`modbus_sim.py`), SNMP (`snmp_sim.py`), Haystack (`haystack_sim.py`), oBIX (`obix_sim.py`) |
| `tests/` | `selftest.js` (unit + every driver against its simulator), `faults*.js` (fault suite per driver), `soak24.js` (24-hour soak with scheduled faults, any driver), `mock-intake.js` (stand-in for the cloud intake API) |
| `image/` | Ready-to-flash images: `boards.json` (the catalogue), `build.sh` (host side), `customise.sh` (inside the image), `overlay/` (service units, `nftables.conf`, `edge-net`, `edge-sys`, `edge-update`, `edge-firstboot`) |
| `tools/` | `build-bacnet-stack.sh`: builds the MS/TP router from a pinned bacnet-stack release; `make_os_list.js`: the Raspberry Pi Imager list for a release |

## Run

```
pip install -r drivers/bacnet-ip/requirements.txt -r drivers/snmp/requirements.txt
sh tools/build-bacnet-stack.sh           # only for MS/TP
node core/main.js --data ./data          # or HEAPY_EDGE_DATA=/data
```
Open `http://<box>:8770`, set the page password, set the BAS port address under Settings, turn on any other connections (MS/TP, Modbus, SNMP, Haystack, oBIX) under Settings → Other connections, then Connect to HEAPY with a pairing code.

Docker (Pi 5, mini-PC or Linux VM): `docker compose up -d`. GitHub Actions builds the image for arm64 and amd64 on every push to main and publishes it as `ghcr.io/heapy-bog/heapy-edge` (`.github/workflows/image.yml`). Host networking is required so BACnet broadcasts reach the BAS network.

## Find what is on the network

Network tab on the setup page (or Network on the box's page in HEAPY Edge Cloud → Scan the network): the box sweeps its subnets and lists every host that answers, with what it looks like: a BACnet device (instance and vendor from its I-Am), an SNMP agent (its description), a Modbus TCP port, a Niagara station, an oBIX or Haystack server, a web page, or just present on the network. The Add-as buttons turn a host into a Modbus, SNMP, Haystack or oBIX connection with the address filled in. It reads only, needs no privileges, and takes a few minutes per /24; subnets larger than /20 are narrowed around the box. BACnet devices also come from the BACnet driver's own scan, which lists their points.

## Flash a box

Any Raspberry Pi 4B (2 GB or more), Pi 5, CM4/CM5, an Orange Pi / Radxa board from `image/boards.json`, or an x86-64 mini-PC (GMKtec, Beelink, NUC class, UEFI) runs HEAPY Edge from a ready-to-flash image, no Docker and no typing on the box.

1. **Pick the board.** In Raspberry Pi Imager: Choose OS → Use custom repository → `https://github.com/HEAPY-BOG/Heapy-edge/releases/latest/download/os_list.json`, then choose the board's entry. For Orange Pi and Radxa, download that board's `.img.xz` from the same release and write it with Imager, balenaEtcher or `dd`.
   For a **mini-PC**: write `heapy-edge-<ver>-x86.img.xz` to a USB stick, boot the PC from the stick (press the boot-menu key, F7/F11/F12 on most), open the setup page, and use System → Install to this computer's drive (only what is in use is copied, so it takes about a minute and the drive may be smaller than the stick; settings and pairing are kept); then shut down, remove the stick and start again. Or write the image straight to the internal drive with a USB-to-NVMe/SATA adapter.
2. **Plug it into the BAS network and power it.** First boot takes about two minutes: the box names itself `heapy-edge-xxxxxx` (from its serial), makes its own host keys, takes a DHCP address and starts.
3. **Open the setup page** at `http://heapy-edge-xxxxxx.local:8770` (or the address from the site's DHCP list). The page walks through the steps: set the page password, give the box its network address (System page: keep DHCP or set a fixed address, hostname), connect to HEAPY Edge Cloud with a pairing code, scan.

What the image does for you: the service runs as its own user under systemd and restarts itself; the firewall (`nftables`) drops everything inbound from outside the site's private networks and allows outbound only HTTPS 443, DNS and NTP to the internet, anything to private networks for the BAS protocols; SSH is off until turned on from the System page; updates come from GitHub Releases over HTTPS, are checked against their SHA-256 and (when `image/release.pub` is set) a minisign signature, and roll back by themselves if the box does not answer within a minute. HEAPY Edge Cloud can start an update or a reboot on any box (Update box / Reboot on the box page).

Proving an image without a board: `sudo tests/boot_check.sh dist/heapy-edge-<ver>-x86.img.xz` boots it in QEMU (the Raspberry Pi image boots in a systemd-nspawn container through qemu-user) and drives it through first boot, the System page, SSH, firewall, sudo limits, updater and a reboot; `node tests/containers_check.js <tag>` runs the published box and cloud containers together; `tests/proxy_check.js` (in the selftest when `caddy` is installed) puts the cloud behind `cloud/Caddyfile.example` over HTTPS and proves sign-in at the proxy, header spoofing blocked, machine paths passing through and a box pairing through it. The boot test also installs a release from a stand-in release server, rolls a broken one back automatically and returns to the shipped release. The Boot test workflow does both after every release build. The x86 run ends by installing the box onto a second, smaller virtual drive and starting from that drive alone; every arm64 image is booted as a container on an arm64 runner.

Speed: `npm run test:perf` (part of the selftest) seeds a large site (400 devices, 24,000 points, 3 million readings) on the box and on the cloud and fails when a page, the check-in or the intake is slower than its budget. Pages and API answers are gzip-compressed and carry ETags, so an unchanged poll costs a few hundred bytes.

Building the images: `sudo image/build.sh rpi` on any Linux machine (needs `qemu-user-static`), or run the **Flash images** workflow in GitHub Actions; a version tag `v*` builds every board and attaches the images, the application tarball and `os_list.json` to the release. Signing: the release public key is `image/release.pub`; a box installs a release only when the tarball's minisign signature verifies against it. The secret key stays off GitHub: after a release is published, run `GH_TOKEN=... tools/sign_release.sh <version>` on the machine that holds the key (it checks the tarball against the release's sha256, signs it and uploads the `.minisig`). If the repository secrets `MINISIGN_SECRET` and `MINISIGN_PASSWORD` are set instead, the workflow signs by itself. No release is published unless the x86 image boots in QEMU and passes `tests/boot_check.sh`.

## HEAPY Edge Cloud

The central service (`cloud/`): boxes pair to it with a one-time code and send readings and check-ins to it (`contracts/upload-api.json`, outbound HTTPS from the box, nothing inbound). People see every site and box, what each box found, live values and trends, and change what a box trends, its settings and run commands (scan, fetch log, restart a driver, upload now, update, reboot); the box picks changes up at its next check-in (about a minute) and confirms them. Every change is in the audit log with who made it.

```
EDGE_CLOUD_DATA=./data-cloud EDGE_CLOUD_DEV_USER=justin npm run start:cloud     # development: http://127.0.0.1:8780
docker compose -f cloud/docker-compose.yml up -d                                # a server: put HTTPS and sign-in in front
```
Settings are environment variables with the prefix `EDGE_CLOUD_` (listed at the top of `cloud/server.js`). Sign-in for people belongs to the reverse proxy in front (it sets `X-Remote-User`; the cloud trusts it only with `EDGE_CLOUD_TRUST_PROXY=1`); roles come from `EDGE_CLOUD_ADMINS` and `EDGE_CLOUD_EDITORS`, everyone else is a viewer. The proxy passes `/api/edge/v1/*` (boxes), `/mcp`, `/oauth/*` and `/.well-known/*` (assistants) through without sign-in; `cloud/Caddyfile.example` shows it. Programs such as HEAPY Atlas use an API key from the Admin page (`Authorization: Bearer <key>`) against `/api/edge/*`; `GET /api/edge/health` needs nothing. AI assistants connect to `<cloud>/mcp` exactly as to a box (below) and see every site; the Allow-page password is `EDGE_CLOUD_ASSIST_PASSWORD`.

## AI assistants

Each box is an MCP server at `http://<box>:8770/mcp`, so Claude Code, Codex, Claude or ChatGPT can answer questions about its devices, points, live values, trends and health (`core/assist.js`). Sign-in is like Novant's: add the box as a custom connector or MCP server (`claude mcp add --transport http edge http://<box>:8770/mcp`, then `/mcp` to sign in), the assistant opens the box's Allow page, you type the setup page password and click Allow, and the box issues it a revocable token (OAuth 2.1 with PKCE and dynamic client registration). Under Settings → AI assistants the box owner picks Read + confirmed edits, Read only, or Off, and can disconnect any assistant. With edits on, an assistant can propose trend on/off, intervals, labels and notes (or a scan); it must show the proposal and call `apply_changes` with `confirm: true`, an invalid batch is never partly applied, and every change is in the audit log. Nothing an assistant does can write to a BAS device. A box is reachable from the site network (or a VPN into it); HEAPY Edge Cloud exposes the same tools for every site behind one public address, which is what claude.ai and ChatGPT connectors can reach.

## Test

```
node tests/selftest.js          # needs Linux root for the simulated networks; --unit for unit checks only
node tests/assist_check.js      # AI assistants: sign-in, MCP tools, confirmed edits (any OS)
node tests/cloud_check.js       # HEAPY Edge Cloud against a real box: pairing, intake, fleet API, settings, commands, assistants (any OS)
node tests/faults.js            # BACnet/IP fault suite (also faults-mstp.js, faults-modbus.js, faults-snmp.js, faults-haystack.js, faults-obix.js)
node tests/soak24.js --kind modbus --hours 24 --dir /tmp/soak-modbus
```
The 24-hour soaks also run on GitHub Actions: Actions → Soak test → Run workflow, pick the driver.

Pass bar for every driver before it is used on a site: the full fault suite passes (device off and back, reboots, lost and garbled replies, slow devices, network loss, driver and box killed) and a 24-hour soak with scheduled faults ends with no unexplained gap, no wrong value and nothing lost between box and server.

Status 2026-12-03: every driver (BACnet/IP, BACnet MS/TP, Modbus, SNMP, Haystack, oBIX) has passed its fault suite and its 24-hour soak on GitHub Actions; verdicts and run ids are in `docs/handoff.md`, results on the `soak-results` branch.

## Adding a protocol

Write a program that follows `contracts/driver-protocol.json` (JSON lines on stdin/stdout: hello, configure, discover, browse, read, optional subscribe), pick a key scheme (`modbus://`, `haystack://` …) and add it under `drivers` in the settings. The core handles schedules, rate limits, the buffer and uploads.

## Safety rules built in

- One request stream per device and one per routed trunk (e.g. an MS/TP network behind a router), a cap on parallel reads, and a per-device request rate (default 5/s).
- Reads batched with ReadPropertyMultiple sized to the device's APDU limit; falls back to ReadProperty for devices without it.
- Scans run inside set time windows; devices that stop answering are retried every 5 minutes, not hammered.
- Readings are only cleared after the server confirms a batch; resends reuse the batch id so nothing is stored twice.
- The box key is kept in `secret.json` (mode 600), never in settings or logs. The setup page needs a password and refuses cross-site posts.

## HEAPY-BOG repositories

| Repository | What it is |
|---|---|
| [Heapy-Atlas](https://github.com/HEAPY-BOG/Heapy-Atlas) | The building data platform: trend data, HEAPY point names, FDD, functional tests, reset screening |
| [BOG-Toolkit](https://github.com/HEAPY-BOG/BOG-Toolkit) | The HEAPY BOG Toolkit hub: one front door to every tool |
| [Project-Hub](https://github.com/HEAPY-BOG/Project-Hub) | The HEAPY Project Hub: one record per project, read by every tool |
| [Utility-Analysis](https://github.com/HEAPY-BOG/Utility-Analysis) | Utility Analysis & Benchmarking: bills, QC and EUI benchmarking in one page |
| [BOGI-Novant](https://github.com/HEAPY-BOG/BOGI-Novant) | BOGI Novant Setup: guided Novant site setup |
| [heapy-data-qc](https://github.com/HEAPY-BOG/heapy-data-qc) | HEAPY Data QC for Claude: the data collection QC and FDD plugin |
| **Heapy-edge** (this one) | HEAPY Edge: the site box that reads BAS points |
| [HTrendTracker](https://github.com/HEAPY-BOG/HTrendTracker) | The Node Atlas 1.0.0 (archived) |

---

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/heapy-logo-white.png"><img src="docs/assets/heapy-logo.png" alt="HEAPY" height="38"></picture></p>

<p align="center"><sub>HEAPY Engineering &middot; Building Optimization &middot; HEAPY Edge</sub></p>
