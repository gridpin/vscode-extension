// Observers of the editor-free core of the VS Code extension: CSV records and the appended columns, the size and
// SHA-256 check, the download into storage, the choice of a local file. The engine test needs code/data/mc.bin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const core = require('../src/core.js');
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const MC = process.env.GRIDPIN_TEST_SHEET || here('../../../data/mc.bin');
// The engine comes from npm (`npm ci` here); without it or the Monaco sheet the engine test skips.
const ENGINE = here('../node_modules/gridpin-wasm/gridpin_wasm.wasm');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-vscode-'));
const sheetOf = (bytes, file = 'xx.bin') => ({
  code: 'xx', name: 'Test', file, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
});
const strip = (text, edits) => {
  // Remove what csvAppendEdits inserted: what is left must be the original, byte for byte.
  const out = core.applyEdits(text, edits);
  let rest = out;
  for (const e of [...edits].sort((a, b) => b.offset - a.offset)) {
    const at = e.offset + edits.filter((x) => x.offset < e.offset).reduce((n, x) => n + x.text.length, 0);
    rest = rest.slice(0, at) + rest.slice(at + e.text.length);
  }
  return { out, rest };
};

test('CSV records: quotes, doubled quotes, a line break inside quotes, CRLF and a last line without a break', () => {
  const text = 'id,address\r\n1,"Rue A, 5"\r\n2,"line\none ""x"""\r\n3,plain';
  const { delimiter, records } = core.parseCsv(text);
  assert.equal(delimiter, ',');
  assert.deepEqual(records.map((r) => r.fields), [['id', 'address'], ['1', 'Rue A, 5'], ['2', 'line\none "x"'], ['3', 'plain']]);
  assert.equal(text.slice(records[1].end, records[1].end + 2), '\r\n');
  assert.equal(records[3].end, text.length);
});

test('the delimiter is read from the first line, outside quotes', () => {
  assert.equal(core.sniffDelimiter('a;b;c\n1,2;3'), ';');
  assert.equal(core.sniffDelimiter('a\tb\n'), '\t');
  assert.equal(core.sniffDelimiter('"x;y;z",b\n'), ',');
  assert.equal(core.sniffDelimiter('single\n'), ',');
});

test('appended columns leave every original byte in place and quote what needs quoting', () => {
  const text = 'id;address;note\n1;Rue A 5;x\n2;;y\n3;"Rue B; 7";z\n';
  const hits = { 'Rue A 5': { lat: 1.5, lon: 2.25, precision: 'house', weak: false }, 'Rue B; 7': { lat: 3, lon: 4, precision: 'street', weak: true } };
  const { edits, stats, delimiter } = core.csvAppendEdits(text, 1, (q) => hits[q] || null);
  assert.equal(delimiter, ';');
  const { out, rest } = strip(text, edits);
  assert.equal(rest, text);
  assert.equal(out, 'id;address;note;gp_lat;gp_lon;gp_precision;gp_weak\n' +
    '1;Rue A 5;x;1.500000;2.250000;house;false\n2;;y;;;;\n3;"Rue B; 7";z;3.000000;4.000000;street;true\n');
  assert.deepEqual(stats, { rows: 3, found: 2, weak: 1, empty: 1 });
});

test('a row shorter than the header and a not-found address get empty cells, not a shifted row', () => {
  const text = 'a,address\n1\n2,nowhere\n';
  const { edits } = core.csvAppendEdits(text, 1, () => null);
  assert.equal(core.applyEdits(text, edits), 'a,address,gp_lat,gp_lon,gp_precision,gp_weak\n1,,,,\n2,nowhere,,,,\n');
});

test('columns that already exist stop the command instead of a second copy', () => {
  assert.throws(() => core.csvAppendEdits('address,gp_lat\nx,1\n', 0, () => null), /already has gp_lat/);
  assert.throws(() => core.csvAppendEdits('', 0, () => null), /empty/);
});

test('a weak answer is said to be weak; nothing found says so', () => {
  const hit = { lat: 1, lon: 2, precision: 'street', weak: true, street: 'Main St', commune: 'X' };
  assert.match(core.describe(hit), /weak: check before use/);
  assert.doesNotMatch(core.describe({ ...hit, weak: false }), /weak/);
  assert.equal(core.describe(null), 'not found');
});

test('empty and overlong lines are not sent to the engine', () => {
  let calls = 0;
  const gp = { geocode: () => { calls += 1; return []; } };
  assert.equal(core.geocodeOne(gp, '   '), null);
  assert.equal(core.geocodeOne(gp, 'x'.repeat(core.MAX_QUERY + 1)), null);
  assert.equal(calls, 0);
  core.geocodeOne(gp, 'a');
  assert.equal(calls, 1);
});

test('verify tells missing, wrong size, wrong sha256 and ok apart', () => {
  const dir = tmp();
  const bytes = Buffer.from('sheet bytes');
  const sheet = sheetOf(bytes);
  const f = path.join(dir, 'f');
  assert.equal(core.verify(f, sheet), 'missing');
  fs.writeFileSync(f, 'short');
  assert.equal(core.verify(f, sheet), 'wrong size');
  fs.writeFileSync(f, Buffer.from('sheet bytez'));
  assert.equal(core.verify(f, sheet), 'wrong sha256');
  fs.writeFileSync(f, bytes);
  assert.equal(core.verify(f, sheet), 'ok');
});

test('a local file is ours first, then the shared CLI folder, and only at the right size', () => {
  const dir = tmp();
  const env = { GRIDPIN_HOME: path.join(dir, 'shared') };
  const sheet = sheetOf(Buffer.from('12345'));
  const storage = path.join(dir, 'own');
  assert.equal(core.localSheet(storage, sheet, env), null);
  const shared = core.sharedPath(sheet, env);
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(shared, '1234');
  assert.equal(core.localSheet(storage, sheet, env), null);
  fs.writeFileSync(shared, '12345');
  assert.equal(core.localSheet(storage, sheet, env), shared);
  const own = core.ownPath(storage, sheet);
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, '12345');
  assert.equal(core.localSheet(storage, sheet, env), own);
});

async function serve(routes) {
  const server = http.createServer((req, res) => {
    const body = routes[req.url];
    if (body === undefined) { res.statusCode = 404; res.end(); return; }
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('download keeps a file only when size and SHA-256 match the release, and leaves no .part behind', async () => {
  const good = Buffer.from('the real sheet');
  const sheet = sheetOf(good, 'good.bin');
  const bad = { ...sheetOf(good, 'bad.bin') };
  const rel = core.REGISTRY.release;
  const srv = await serve({ [`/${rel}/good.bin`]: good, [`/${rel}/bad.bin`]: Buffer.from('the fake sheet') });
  try {
    const storage = tmp();
    let last = 0;
    const p = await core.download(storage, sheet, { base: srv.base + '/', progress: (d) => { last = d; } });
    assert.equal(p, core.ownPath(storage, sheet));
    assert.equal(fs.readFileSync(p, 'utf8'), 'the real sheet');
    assert.equal(last, good.length);
    await assert.rejects(core.download(storage, bad, { base: srv.base }), /wrong sha256; the file was not kept/);
    assert.equal(fs.existsSync(core.ownPath(storage, bad)), false);
    await assert.rejects(core.download(storage, { ...sheet, file: 'none.bin' }, { base: srv.base }), /answered 404/);
    assert.deepEqual(fs.readdirSync(path.join(storage, rel)).sort(), ['good.bin']);
  } finally {
    srv.close();
  }
});

test('a download already on disk and verified is not fetched again', async () => {
  const bytes = Buffer.from('abc');
  const sheet = sheetOf(bytes, 'have.bin');
  const storage = tmp();
  fs.mkdirSync(path.join(storage, core.REGISTRY.release), { recursive: true });
  fs.writeFileSync(core.ownPath(storage, sheet), bytes);
  const p = await core.download(storage, sheet, { base: 'http://127.0.0.1:9', fetchImpl: () => { throw new Error('fetched'); } });
  assert.equal(p, core.ownPath(storage, sheet));
});

test('the registry copy is the engine registry, byte for byte', () => {
  assert.equal(fs.readFileSync(here('../sheets.json'), 'utf8'), fs.readFileSync(here('../../../gridpin/sheets.json'), 'utf8'));
});

test('the engine in the package answers a CSV column on the Monaco sheet', { skip: !(fs.existsSync(MC) && fs.existsSync(ENGINE)) && 'npm ci here and make mc' }, async () => {
  const gp = await core.openEngine(MC);
  const text = 'name,address\nA,"boulevard des moulins 27, monaco"\nB,rue Quorvalix 5 monaco\n';
  const { edits, stats } = core.csvAppendEdits(text, 1, (q) => core.geocodeOne(gp, q));
  const rows = core.parseCsv(core.applyEdits(text, edits)).records.map((r) => r.fields);
  assert.equal(rows[1][4], 'house');
  assert.equal(rows[1][5], 'false');
  assert.ok(Math.abs(Number(rows[1][2]) - 43.7437) < 0.001);
  assert.ok(rows[2][4] === '' || rows[2][5] === 'true' || rows[2][4] !== 'house', 'an invented street is not a house');
  assert.equal(stats.rows, 2);
});

test('several selected lines become a CSV whose labels with commas stay one cell', () => {
  const hit = { lat: 43.7, lon: 7.4, precision: 'house', weak: false, housenumber: '27', street: 'Bd des Moulins', postcode: '98000', commune: 'Monaco' };
  const csv = core.selectionCsv(['bd des moulins 27, monaco', '', 'nowhere 1'], (q) => (q.startsWith('bd') ? hit : null));
  const rows = core.parseCsv(csv).records.map((r) => r.fields);
  assert.deepEqual(rows, [
    ['query', 'lat', 'lon', 'precision', 'label', 'weak'],
    ['bd des moulins 27, monaco', '43.700000', '7.400000', 'house', '27 Bd des Moulins, 98000, Monaco', 'false'],
    ['nowhere 1', '', '', '', '', ''],
  ]);
});

test('the README names every country of the registry on its first lines, and no other', () => {
  const readme = fs.readFileSync(here('../README.md'), 'utf8');
  const line = readme.split('\n').find((l) => l.startsWith('**Countries:**'));
  assert.ok(readme.split('\n').indexOf(line) <= 3, 'the country line comes first');
  const named = line.replace('**Countries:**', '').split('.')[0].split(',').map((s) => s.trim()).sort();
  assert.deepEqual(named, core.REGISTRY.sheets.map((s) => s.name).sort());
  assert.match(line, /no answers/);
});

test('the editor path geocodes in slices, reports progress, gives the same edits and stops on cancel', async () => {
  const text = 'address\n' + Array.from({ length: 45 }, (_, i) => `Street ${i}`).join('\n') + '\n';
  const geocode = (q) => ({ lat: q.length, lon: 1, precision: 'street', weak: q.endsWith('3') });
  const seen = [];
  const r = await core.csvAppendEditsAsync(text, 0, geocode, { slice: 20, progress: (d, t) => seen.push([d, t]) });
  assert.deepEqual(seen, [[20, 45], [40, 45], [45, 45]]);
  assert.deepEqual(r, core.csvAppendEdits(text, 0, geocode));
  let calls = 0;
  const stopped = await core.csvAppendEditsAsync(text, 0, (q) => { calls += 1; return geocode(q); },
    { slice: 20, cancelled: () => calls >= 20 });
  assert.equal(stopped, null);
  assert.equal(calls, 20);
});
