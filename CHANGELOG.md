# Changelog

Release notes start here.

## 0.5.0
4 December 2026. HEAPY Edge Cloud: the central service boxes report to (`cloud/`). Pairing codes, readings intake with duplicate protection, check-in with settings and commands going back to the box, fleet pages in the HEAPY brand (sites, boxes, devices, points, trends, CSV), API keys for HEAPY Atlas, a fleet-wide AI assistant with the same sign-in as a box, audit log, Docker image and an example reverse proxy. The box sends `X-HEAPY-ATLAS: 1`, runs cloud commands (scan, restart a driver, send its log, upload now) and takes labels and notes from the cloud. `tests/cloud_check.js` proves it end to end with a real box.

## 0.4.0
The version in `package.json` on 4 December 2026.
