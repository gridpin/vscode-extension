// GridPin for VS Code: three commands over the engine in WebAssembly and one country file on this machine.
// Nothing is sent anywhere; the only network request is the country download the user starts.
'use strict';

const vscode = require('vscode');
const core = require('./core');

let engine = null; // { code, gp }
let storage = '';

const config = () => vscode.workspace.getConfiguration('gridpin');
const fail = (e) => vscode.window.showErrorMessage(`GridPin: ${e && e.message ? e.message : e}`);

async function pickCountry(placeHolder) {
  const items = core.REGISTRY.sheets.map((s) => ({
    label: s.name,
    description: `${(s.size / 1e6).toFixed(0)} MB`,
    detail: core.localSheet(storage, s) ? 'downloaded' : undefined,
    sheet: s,
  }));
  const choice = await vscode.window.showQuickPick(items, { placeHolder });
  return choice ? choice.sheet : null;
}

async function downloadCountry(sheet) {
  sheet = sheet || (await pickCountry('Country to download (one file per country; answers come only for it)'));
  if (!sheet) return null;
  const big = config().get('largeSheetWarningMB', 600);
  if (sheet.size / 1e6 > big) {
    const ok = await vscode.window.showWarningMessage(
      `The ${sheet.name} file is ${(sheet.size / 1e6).toFixed(0)} MB; it is held in memory while the extension geocodes.`,
      { modal: true }, 'Download');
    if (ok !== 'Download') return null;
  }
  const file = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: `GridPin: downloading ${sheet.name}`,
    cancellable: true,
  }, async (progress, token) => {
    const abort = new AbortController();
    token.onCancellationRequested(() => abort.abort());
    let shown = 0;
    return core.download(storage, sheet, {
      base: config().get('downloadBaseUrl', 'https://dl.gridpin.dev'),
      signal: abort.signal,
      progress: (done, total) => {
        const pct = Math.floor((done / total) * 100);
        if (pct > shown) {
          progress.report({ increment: pct - shown, message: `${pct}%` });
          shown = pct;
        }
      },
    });
  });
  await config().update('country', sheet.code, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage(`GridPin: ${sheet.name} is ready (checked against the release, SHA-256).`);
  return file;
}

/** The engine for the chosen country; offers the download when the file is not here yet. */
async function ensureEngine() {
  let sheet = core.findSheet(config().get('country', ''));
  if (!sheet) {
    sheet = await pickCountry('Which country are your addresses in? GridPin answers only for that country.');
    if (!sheet) return null;
    await config().update('country', sheet.code, vscode.ConfigurationTarget.Global);
  }
  if (engine && engine.code === sheet.code) return engine.gp;
  let file = core.localSheet(storage, sheet);
  if (!file) {
    const go = await vscode.window.showInformationMessage(
      `GridPin needs the ${sheet.name} file (${(sheet.size / 1e6).toFixed(0)} MB) on this machine.`, 'Download', 'Other country');
    if (go === 'Other country') {
      await config().update('country', undefined, vscode.ConfigurationTarget.Global);
      return ensureEngine();
    }
    if (go !== 'Download') return null;
    file = await downloadCountry(sheet);
    if (!file) return null;
  }
  engine = null;
  const gp = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: `GridPin: opening ${sheet.name}` },
    () => core.openEngine(file));
  engine = { code: sheet.code, gp };
  return gp;
}

async function geocodeSelection() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return vscode.window.showInformationMessage('GridPin: open a file and select an address first.');
  const sel = editor.selection;
  const text = sel.isEmpty ? editor.document.lineAt(sel.active.line).text : editor.document.getText(sel);
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return vscode.window.showInformationMessage('GridPin: the selection is empty.');
  const gp = await ensureEngine();
  if (!gp) return;
  const one = (q) => core.geocodeOne(gp, q);
  if (lines.length === 1) {
    const hit = one(lines[0]);
    if (!hit) return vscode.window.showWarningMessage(`GridPin: not found in ${engine.code.toUpperCase()}: ${lines[0].trim()}`);
    const coords = `${hit.lat.toFixed(6)}, ${hit.lon.toFixed(6)}`;
    const show = hit.weak ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const act = await show(`GridPin: ${core.describe(hit)}`, 'Insert', 'Copy');
    if (act === 'Copy') await vscode.env.clipboard.writeText(coords);
    if (act === 'Insert') {
      const end = sel.isEmpty ? editor.document.lineAt(sel.active.line).range.end : sel.end;
      await editor.edit((b) => b.insert(end, ` (${coords})`));
    }
    return;
  }
  const answers = new Map();
  const done = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `GridPin: geocoding ${lines.length} lines`, cancellable: true },
    async (progress, token) => {
      for (let i = 0; i < lines.length; i += 20) {
        if (token.isCancellationRequested) return false;
        for (const l of lines.slice(i, i + 20)) answers.set(l.trim(), one(l));
        progress.report({ increment: (Math.min(20, lines.length - i) / lines.length) * 100 });
        await new Promise((r) => setImmediate(r));
      }
      return true;
    });
  if (!done) return vscode.window.showInformationMessage('GridPin: cancelled.');
  const csv = core.selectionCsv(lines, (q) => answers.get(q.trim()) ?? null);
  const doc = await vscode.workspace.openTextDocument({ language: 'csv', content: csv });
  await vscode.window.showTextDocument(doc, { preview: false });
}

// `column` (a header name or a 0-based index) skips the column question: for keybindings, tasks and tests.
async function addToCsv(args = {}) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return vscode.window.showInformationMessage('GridPin: open a CSV file first.');
  const doc = editor.document;
  const text = doc.getText();
  const version = doc.version;
  const { records } = core.parseCsv(text);
  if (records.length < 2) return vscode.window.showInformationMessage('GridPin: the file has no rows under a header.');
  const header = records[0].fields;
  const guess = header.findIndex((h) => /address|adresse|direcci|endere|adres|indirizzo/i.test(h));
  const items = header.map((h, i) => ({ label: h || `(column ${i + 1})`, description: `column ${i + 1}`, index: i }));
  if (guess > 0) items.unshift(items.splice(guess, 1)[0]);
  const given = typeof args.column === 'number' ? args.column : header.indexOf(args.column);
  const choice = args.column !== undefined && given >= 0 && given < header.length ? { index: given }
    : await vscode.window.showQuickPick(items, { placeHolder: 'Which column holds the full address?' });
  if (!choice) return;
  const gp = await ensureEngine();
  if (!gp) return;
  const total = records.length - 1;
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `GridPin: geocoding ${total} rows`, cancellable: true },
    async (progress, token) => {
      let shown = 0;
      return core.csvAppendEditsAsync(text, choice.index, (q) => core.geocodeOne(gp, q), {
        cancelled: () => token.isCancellationRequested,
        progress: (done) => {
          const pct = Math.floor((done / total) * 100);
          if (pct > shown) {
            progress.report({ increment: pct - shown, message: `${done} of ${total}` });
            shown = pct;
          }
        },
      });
    });
  if (!result) return vscode.window.showInformationMessage('GridPin: cancelled; the file was not changed.');
  if (doc.version !== version) throw new Error('the file changed while it was geocoded; run the command again');
  const { edits, stats } = result;
  const we = new vscode.WorkspaceEdit();
  for (const e of edits) we.insert(doc.uri, doc.positionAt(e.offset), e.text);
  if (!(await vscode.workspace.applyEdit(we))) throw new Error('the editor refused the edit');
  vscode.window.showInformationMessage(
    `GridPin: ${stats.found} of ${stats.rows} rows have a point (${stats.weak} weak: check before use; ` +
    `${stats.empty} empty). Ctrl+Z undoes it.`);
  return stats;
}

function guard(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      fail(e);
      return undefined;
    }
  };
}

function activate(context) {
  storage = context.globalStorageUri.fsPath;
  context.subscriptions.push(
    vscode.commands.registerCommand('gridpin.downloadCountry', guard((code) => downloadCountry(
      typeof code === 'string' ? core.findSheet(code) : null))),
    vscode.commands.registerCommand('gridpin.geocodeSelection', guard(geocodeSelection)),
    vscode.commands.registerCommand('gridpin.addToCsv', guard((args) => addToCsv(args || {}))),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('gridpin.country')) engine = null;
    }),
  );
}

function deactivate() {
  engine = null;
}

module.exports = { activate, deactivate };
