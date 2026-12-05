'use strict';
// Writes the Raspberry Pi Imager repository file for a HEAPY Edge release:
//   node tools/make_os_list.js <version> <dist-dir> [download-base-url]
// Every image in <dist-dir> (heapy-edge-<ver>-<board>.img.xz with its .sha256) becomes an
// entry. In Raspberry Pi Imager, Choose OS -> Use custom repository ->
//   https://github.com/HEAPY-BOG/Heapy-edge/releases/latest/download/os_list.json
// lists the boards; the same file serves the download page for Orange Pi and Radxa boards.
const fs = require('node:fs');
const path = require('node:path');

const [version, dist, base] = process.argv.slice(2);
if (!version || !dist) { console.error('usage: make_os_list.js <version> <dist-dir> [download-base-url]'); process.exit(2); }
const dl = (base || `https://github.com/HEAPY-BOG/Heapy-edge/releases/download/v${version}`).replace(/\/$/, '');
const boards = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'image', 'boards.json'), 'utf8')).boards;

const items = [];
const downloads = [];
for (const b of boards) {
  const file = `heapy-edge-${version}-${b.id}.img.xz`;
  const p = path.join(dist, file);
  if (!fs.existsSync(p)) continue;
  const sha = fs.readFileSync(`${p}.sha256`, 'utf8').trim().split(/\s+/)[0];
  const size = fs.statSync(p).size;
  const entry = {
    name: `HEAPY Edge ${version}: ${b.name}`,
    description: `${b.notes} Needs ${b.min_ram_gb} GB RAM or more and wired Ethernet. First boot takes about two minutes; then open http://heapy-edge-xxxxxx.local:8770 (name on the setup card).`,
    url: `${dl}/${file}`,
    image_download_size: size,
    image_download_sha256: sha,
    release_date: new Date().toISOString().slice(0, 10),
    board: b.id,
    family: b.family,
    ...(b.imager_devices ? { devices: b.imager_devices } : {}),
  };
  // Raspberry Pi Imager lists the boards it can write; x86 images are plain downloads
  if (b.imager === false) downloads.push(entry); else items.push(entry);
}
const out = { os_list: items, downloads, heapy_edge: { version, boards: [...items, ...downloads].map(i => i.board) } };
fs.writeFileSync(path.join(dist, 'os_list.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`os_list.json: ${items.length} image(s) for ${version}`);
