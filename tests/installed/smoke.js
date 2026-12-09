'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const vscode = require('vscode');
const pin = require('../../.github/language-server-release.json');
const { ridFor, executableForRid } = require('../../server-platform');

const EXTENSION_ID = 'cvololang.cvolo-language';

async function until(check, description) {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
        const value = await check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 250));
    }

    throw new Error('Timed out: ' + description);
}

async function run() {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension, 'Cvolo must be installed from the VSIX');
    const relative = path.relative(fs.realpathSync(process.env.CVOLO_INSTALLED_EXTENSIONS_DIR),
        fs.realpathSync(extension.extensionPath));
    assert.ok(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative),
        'Cvolo must run from the private installation, not the source checkout');

    const config = vscode.workspace.getConfiguration('cvolo');
    assert.equal(config.get('server.path', ''), '');
    const diagnostics = process.env.CVOLO_E2E_DIAGNOSTICS === '1';
    assert.equal(config.get('debug.logging'), diagnostics ? 'on' : 'auto');

    const rid = ridFor(process.platform, process.arch);
    assert.ok(rid, 'supported host RID');
    const serverDir = path.join(extension.extensionPath, 'server', rid);
    const manifest = JSON.parse(fs.readFileSync(path.join(serverDir, 'bundle-manifest.json'), 'utf8'));
    assert.equal(manifest.rid, rid);
    const server = path.join(serverDir, executableForRid(rid));
    const version = spawnSync(server, ['--version', '--json'], {
        encoding: 'utf8', windowsHide: true, timeout: 15000
    });
    assert.ifError(version.error);
    assert.equal(version.status, 0, version.stderr);
    const identity = JSON.parse(version.stdout);
    // The published release pin stays immutable. A candidate workflow supplies the
    // independently checked-out server commit and expects every other field unchanged.
    const expected = { ...pin };
    if (process.env.CVOLO_E2E_LSP_COMMIT) {
        assert.match(process.env.CVOLO_E2E_LSP_COMMIT, /^[0-9a-f]{40}$/);
        expected.languageServerCommit = process.env.CVOLO_E2E_LSP_COMMIT;
    }

    for (const key of Object.keys(expected)) {
        assert.equal(manifest[key], expected[key], 'manifest ' + key);
        assert.equal(identity[key], expected[key], 'executable ' + key);
    }
    assert.equal(identity.rid, rid);
    // Both arms of this experiment must use the same Tooling build and runtime
    // provenance as the published v0.1.3 bundle. A different installed SDK can
    // otherwise change the publish even with an identical net10.0 target.
    for (const source of [manifest, identity]) {
        assert.equal(source.toolingCommit, '20aed6adaff1ff12e965629103ffeae7c541848f');
        assert.equal(source.targetFramework, 'net10.0');
        assert.equal(source.runtimeVersion, '10.0.13');
    }
    console.log('[installed] bundled server:', server, JSON.stringify(identity));
    if (process.env.CVOLO_E2E_PACKAGE_FEED) {
        const nativeFiles = manifest.files.filter(file => /sodium|blake3/i.test(file.path || ''));
        console.log('[installed:package:native] ' + JSON.stringify({
            probe: process.env.CVOLO_E2E_SODIUM_PROBE === '1',
            files: nativeFiles
        }));
    }

    const api = await extension.activate();
    const client = await until(() => {
        const current = api.getClient();
        return current?.isRunning() && current.initializeResult ? current : null;
    }, 'installed language client initialize');

    const workspace = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const document = await vscode.workspace.openTextDocument(path.join(workspace, 'window-initializer.cvl'));
    await vscode.window.showTextDocument(document);
    assert.equal(document.languageId, 'cvolo');

    // Check the normal editor provider path, not just a raw protocol connection.
    const local = document.getText().indexOf('windo');
    assert.ok(local >= 0);
    await until(async () => {
        const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider',
            document.uri, document.positionAt(local + 1));
        return (hovers || []).some(hover => hover.contents.some(content =>
            (typeof content === 'string' ? content : content.value || '').includes('Window windo')));
    }, 'hover for typed local in installed extension');

    const tokens = await until(async () => {
        const result = await client.sendRequest('textDocument/semanticTokens/full', {
            textDocument: { uri: document.uri.toString() }
        });
        return result?.data?.length > 0 ? result : null;
    }, 'non-empty semantic tokens');
    assert.equal(tokens.data.length % 5, 0);

    console.log('[installed] initialize, hover and semantic tokens passed');

    // Reuse the established editor-host contract against the installed extension.
    // It exercises completion, signature help, typing, and semantic highlighting.
    await require('../suite/index').run();
    await require('./theme-switch').run(api);
    await require('./editor-recovery').run(api);
    await require('./large-project').run(api);
    if (process.env.CVOLO_E2E_PACKAGE_FEED) {
        await require('./package-project').run(api);
    }

    if (diagnostics) {
        // Close the measured server gracefully while the host is still running.
        // This flushes the session counters before the runner reads the logs.
        const measuredClient = api.getClient();
        await vscode.commands.executeCommand('cvolo.restartLanguageServer');
        await until(() => {
            const current = api.getClient();
            return current && current !== measuredClient && current.isRunning();
        }, 'flush diagnostic workload metrics through server restart');
    }
}

module.exports = { run };
