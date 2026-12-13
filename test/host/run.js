// Life of the extension in a real VS Code (PRINCIPLES 6.23, third source). Run by host.sh: the .vsix is installed
// into a clean profile, then VS Code starts this file as its test runner twice — phase "first" (no country file:
// the geocoding command offers the download and downloads nothing by itself; the download from a local mirror of
// the release; the CSV command) and phase "restart" (the file is found, nothing is downloaded, the mirror is down).
'use strict';
const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');

const ID = 'gridpin.gridpin-geocoder';
const out = process.env.GP_HOST_OUT;
const phase = process.env.GP_HOST_PHASE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const race = (p, ms) => Promise.race([p.then((v) => ({ done: true, v })), sleep(ms).then(() => ({ done: false }))]);

async function editorWith(text, language) {
  const doc = await vscode.workspace.openTextDocument({ content: text, language });
  const ed = await vscode.window.showTextDocument(doc);
  return ed;
}

function sheetsIn(dir) {
  const found = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.bin') || e.name.endsWith('.part')) found.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return found.sort();
}

exports.run = async function run() {
  const r = { phase, steps: [] };
  const step = (name, ok, detail) => r.steps.push({ name, ok: Boolean(ok), detail });
  try {
    const ext = vscode.extensions.getExtension(ID);
    step('installed from the .vsix', ext && ext.extensionPath.includes('extensions-dir'), ext && ext.extensionPath);
    const storage = path.join(process.env.GP_USER_DATA, 'User', 'globalStorage', ID);
    if (phase === 'first') {
      step('no country file before the first command', sheetsIn(storage).length === 0, sheetsIn(storage));
      const ed = await editorWith('Knez Mihailova 5, Beograd\n', 'plaintext');
      ed.selection = new vscode.Selection(0, 0, 0, 25);
      const first = await race(vscode.commands.executeCommand('gridpin.geocodeSelection'), 4000);
      step('without a file the command waits on the user (offer shown), downloads nothing', !first.done && sheetsIn(storage).length === 0,
        { done: first.done, files: sheetsIn(storage) });
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      const t0 = Date.now();
      await vscode.commands.executeCommand('gridpin.downloadCountry', 'rs');
      step('download of Serbia from the mirror, checked and kept', sheetsIn(storage).join() === 'v0.12.0/serbia.bin',
        { files: sheetsIn(storage), ms: Date.now() - t0 });
      step('the country setting is rs', vscode.workspace.getConfiguration('gridpin').get('country') === 'rs');
    } else {
      step('the file is still there after the restart', sheetsIn(storage).join() === 'v0.12.0/serbia.bin', sheetsIn(storage));
    }
    // Several lines: a new CSV document (one line would wait on Insert/Copy).
    const ed2 = await editorWith('Knez Mihailova 5, Beograd\nBulevar oslobođenja 100, Novi Sad\nUlica Kvorvaliks 9, Niš\n', 'plaintext');
    ed2.selection = new vscode.Selection(0, 0, 3, 0);
    const t1 = Date.now();
    await vscode.commands.executeCommand('gridpin.geocodeSelection');
    await sleep(500);
    const csv = vscode.window.activeTextEditor.document.getText();
    step('several lines open a CSV with a row each', csv.startsWith('query,lat,lon,precision,label,weak') && csv.trim().split('\n').length === 4,
      { ms: Date.now() - t1, csv });
    const ed3 = await editorWith('id;adresa\n1;"Knez Mihailova 5, Beograd"\n2;\n3;Kralja Petra 10, Beograd\n', 'csv');
    const v0 = ed3.document.version;
    const stats = await vscode.commands.executeCommand('gridpin.addToCsv', { column: 'adresa' });
    r.versions = [v0, ed3.document.version];
    const text = ed3.document.getText();
    step('the CSV command appends four columns and keeps the rest', text.startsWith('id;adresa;gp_lat;gp_lon;gp_precision;gp_weak\n1;"Knez Mihailova 5, Beograd";') && /\n2;;;;;\n/.test(text),
      { stats, text });
    // One WorkspaceEdit is one undo step: the version grows by exactly one. The undo key itself is not pressed here:
    // a VS Code window in the background (the user works elsewhere) does not route 'undo' to its editor.
    step('the whole CSV change is one edit (one undo step)', r.versions[1] === r.versions[0] + 1, r.versions);
    step('no .part file is left', !sheetsIn(storage).some((f) => f.endsWith('.part')), sheetsIn(storage));
  } catch (e) {
    step('no exception', false, String(e && e.stack || e));
  }
  fs.writeFileSync(out, JSON.stringify(r, null, 1));
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
};
