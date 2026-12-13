// The part of the extension that does not need the editor: the sheet registry, download with a size and SHA-256
// check, loading the engine, CSV parsing and the columns added to it. extension.js wires it to VS Code commands;
// test/core.test.mjs checks it in plain Node.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// sheets.json is a byte copy of the engine's gridpin/sheets.json (tools/sheet_copies.py keeps it equal).
const REGISTRY = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sheets.json'), 'utf8'));

function findSheet(country) {
  const key = String(country || '').trim().toLowerCase();
  return REGISTRY.sheets.find((s) => s.code === key || s.name.toLowerCase() === key) || null;
}

// The folder the CLI and gridpin-mcp share: GRIDPIN_HOME, else $XDG_CACHE_HOME/gridpin, else ~/.cache/gridpin.
function sharedHome(env = process.env) {
  const tilde = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);
  if (env.GRIDPIN_HOME) return tilde(env.GRIDPIN_HOME);
  if (env.XDG_CACHE_HOME) return path.join(tilde(env.XDG_CACHE_HOME), 'gridpin');
  return path.join(os.homedir(), '.cache', 'gridpin');
}

const ownPath = (storage, sheet) => path.join(storage, REGISTRY.release, sheet.file);
const sharedPath = (sheet, env) => path.join(sharedHome(env), REGISTRY.release, sheet.file);
const urlOf = (base, sheet) => `${String(base).replace(/\/+$/, '')}/${REGISTRY.release}/${sheet.file}`;

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const block = Buffer.alloc(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, block, 0, block.length, null)) > 0) hash.update(block.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** 'ok' | 'missing' | 'wrong size' | 'wrong sha256' of a file against a sheet of the registry. */
function verify(file, sheet) {
  const size = sizeOf(file);
  if (size < 0) return 'missing';
  if (size !== sheet.size) return 'wrong size';
  return sha256(file) === sheet.sha256 ? 'ok' : 'wrong sha256';
}

/** A downloaded sheet's path: ours first, then the CLI's shared folder; null when neither has the right size. */
function localSheet(storage, sheet, env) {
  for (const p of [ownPath(storage, sheet), sharedPath(sheet, env)]) {
    if (sizeOf(p) === sheet.size) return p;
  }
  return null;
}

/**
 * Download a sheet into storage: a .part file, then size and SHA-256 against the release, then rename.
 * `progress(done, total)` is called as bytes arrive; `signal` aborts. Returns the path.
 */
async function download(storage, sheet, { base, progress = () => {}, signal, fetchImpl = fetch } = {}) {
  const target = ownPath(storage, sheet);
  if (verify(target, sheet) === 'ok') return target;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const part = `${target}.${process.pid}.part`;
  const url = urlOf(base, sheet);
  try {
    const response = await fetchImpl(url, { signal });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const out = fs.createWriteStream(part);
    let done = 0;
    try {
      for await (const chunk of response.body) {
        done += chunk.length;
        progress(done, sheet.size);
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      }
    } finally {
      await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    }
    const verdict = verify(part, sheet);
    if (verdict !== 'ok') throw new Error(`${url}: ${verdict}; the file was not kept`);
    fs.renameSync(part, target);
    return target;
  } finally {
    fs.rmSync(part, { force: true });
  }
}

/**
 * Load the engine (gridpin-wasm) with a sheet file. The file is read straight into the engine's memory in 16 MB
 * blocks, not into a Node buffer first: a second whole copy of a 1.45 GB sheet would double the peak.
 */
async function openEngine(sheetFile) {
  const { GridPin, wasmUrl } = await import('gridpin-wasm');
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmUrl), {});
  const gp = new GridPin(instance.exports);
  const size = fs.statSync(sheetFile).size;
  const at = gp.x.gw_alloc(size);
  const fd = fs.openSync(sheetFile, 'r');
  try {
    // the view is taken after the allocation: memory does not grow while the file is read
    const view = new Uint8Array(gp.x.memory.buffer, at, size);
    let done = 0;
    while (done < size) {
      const n = fs.readSync(fd, view, done, Math.min(1 << 24, size - done), done);
      if (n <= 0) throw new Error(`${sheetFile}: the file ended after ${done} of ${size} bytes`);
      done += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (gp.x.gw_open(at, size) !== 0) throw new Error(gp.result());
  return gp;
}

// ---- answers ----

const MAX_QUERY = 1000;

/** The first answer for one address, or null; empty and overlong lines are not sent to the engine. */
function geocodeOne(gp, text) {
  const q = String(text).trim();
  if (!q || q.length > MAX_QUERY) return null;
  const hits = gp.geocode(q, 1);
  return hits.length ? hits[0] : null;
}

function labelOf(hit) {
  const street = [hit.housenumber, hit.street].filter(Boolean).join(' ');
  return [street, hit.postcode, hit.commune].filter(Boolean).join(', ');
}

const fix = (v) => (Number.isFinite(v) ? v.toFixed(6) : '');

/** One line for a person: "lat, lon — label (precision)", with the weak mark when the answer needs a check. */
function describe(hit) {
  if (!hit) return 'not found';
  const weak = hit.weak ? ', weak: check before use' : '';
  return `${fix(hit.lat)}, ${fix(hit.lon)} — ${labelOf(hit) || 'no label'} (${hit.precision}${weak})`;
}

// ---- CSV ----

/** The delimiter of a CSV by its first line: tab, semicolon or comma, whichever occurs most outside quotes. */
function sniffDelimiter(text) {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && ch in counts) counts[ch] += 1;
  }
  const [best, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return n > 0 ? best : ',';
}

/**
 * Records of a CSV (RFC 4180: quotes, doubled quotes, line breaks inside quotes, CRLF). Each record: its fields and
 * `end`, the offset where the record's text ends (before its line break), so columns can be appended there without
 * touching the bytes before. A last empty line is not a record.
 */
function parseCsv(text, delimiter = sniffDelimiter(text)) {
  const records = [];
  let fields = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const finish = (end) => {
    fields.push(field);
    records.push({ fields, end });
    fields = [];
    field = '';
  };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (ch === '"') quoted = false;
      else field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      i += 1;
    } else if (ch === delimiter) {
      fields.push(field);
      field = '';
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      finish(i);
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += ch;
      i += 1;
    }
  }
  if (field !== '' || fields.length) finish(text.length);
  return { delimiter, records };
}

const ADDED = ['gp_lat', 'gp_lon', 'gp_precision', 'gp_weak'];

function quote(value, delimiter) {
  const s = String(value);
  return /["\r\n]/.test(s) || s.includes(delimiter) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The insertions that add gp_lat, gp_lon, gp_precision and gp_weak at the end of every record: [{offset, text}].
 * The header gets the names; a record whose address cell is empty or missing gets empty cells; `geocode(address)`
 * returns a hit or null. Columns that already exist under these names stop the command (no silent second copy).
 */
function csvAppendEdits(text, column, geocode) {
  const plan = csvPlan(text, column);
  const hits = plan.addresses.map((a) => (a && a.trim() ? geocode(a) : null));
  return csvFinish(plan, hits);
}

/** The records and the address of each row, before any geocoding; the header clash and an empty file stop here. */
function csvPlan(text, column) {
  const { delimiter, records } = parseCsv(text);
  if (!records.length) throw new Error('the file is empty');
  const header = records[0].fields;
  const clash = ADDED.filter((name) => header.includes(name));
  if (clash.length) throw new Error(`the file already has ${clash.join(', ')}: remove them or use another copy`);
  return { delimiter, records, addresses: records.slice(1).map((r) => r.fields[column]) };
}

/**
 * The same as csvAppendEdits for the editor: rows are geocoded in slices with a pause between them, so the editor
 * stays responsive, `progress(done, total)` is called after each slice and `cancelled()` stops before the next one
 * (then null is returned and nothing is changed).
 */
async function csvAppendEditsAsync(text, column, geocode, { progress = () => {}, cancelled = () => false, slice = 20 } = {}) {
  const plan = csvPlan(text, column);
  const hits = [];
  for (let i = 0; i < plan.addresses.length; i += slice) {
    if (cancelled()) return null;
    for (const a of plan.addresses.slice(i, i + slice)) hits.push(a && a.trim() ? geocode(a) : null);
    progress(hits.length, plan.addresses.length);
    await new Promise((r) => setImmediate(r));
  }
  return csvFinish(plan, hits);
}

function csvFinish({ delimiter, records, addresses }, hits) {
  const edits = [{ offset: records[0].end, text: ADDED.map((n) => delimiter + n).join('') }];
  const stats = { rows: 0, found: 0, weak: 0, empty: 0 };
  records.slice(1).forEach((record, i) => {
    stats.rows += 1;
    const hit = hits[i];
    if (!addresses[i] || !addresses[i].trim()) stats.empty += 1;
    else if (hit) {
      stats.found += 1;
      if (hit.weak) stats.weak += 1;
    }
    const cells = hit ? [fix(hit.lat), fix(hit.lon), hit.precision, hit.weak ? 'true' : 'false'] : ['', '', '', ''];
    edits.push({ offset: record.end, text: cells.map((c) => delimiter + quote(c, delimiter)).join('') });
  });
  return { edits, stats, delimiter };
}

/** Apply insertions to a string (for tests and for files not open in the editor). */
function applyEdits(text, edits) {
  let out = '';
  let at = 0;
  for (const e of [...edits].sort((a, b) => a.offset - b.offset)) {
    out += text.slice(at, e.offset) + e.text;
    at = e.offset;
  }
  return out + text.slice(at);
}

/** The new CSV for several selected lines: query, lat, lon, precision, label, weak. */
function selectionCsv(lines, geocode) {
  const rows = [['query', 'lat', 'lon', 'precision', 'label', 'weak']];
  for (const line of lines) {
    const q = line.trim();
    if (!q) continue;
    const hit = geocode(q);
    rows.push(hit ? [q, fix(hit.lat), fix(hit.lon), hit.precision, labelOf(hit), hit.weak ? 'true' : 'false']
      : [q, '', '', '', '', '']);
  }
  return rows.map((r) => r.map((c) => quote(c, ',')).join(',')).join('\n') + '\n';
}

module.exports = {
  REGISTRY,
  MAX_QUERY,
  ADDED,
  findSheet,
  sharedHome,
  ownPath,
  sharedPath,
  urlOf,
  sha256,
  verify,
  localSheet,
  download,
  openEngine,
  geocodeOne,
  labelOf,
  describe,
  sniffDelimiter,
  parseCsv,
  csvAppendEdits,
  csvAppendEditsAsync,
  applyEdits,
  selectionCsv,
};
