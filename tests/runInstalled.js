'use strict';

// Install the exact VSIX into a private profile. Only a tiny test harness is a
// development extension; Cvolo itself is loaded through normal installation.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const os = require('node:os');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } = require('@vscode/test-electron');

async function main() {
    const vsix = process.argv[2] && path.resolve(process.argv[2]);
    if (!vsix || !fs.statSync(vsix, { throwIfNoEntry: false })?.isFile()) {
        throw new Error('Usage: node tests/runInstalled.js <path-to-vsix>');
    }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvolo-installed-'));
    const extensionsDir = path.join(root, 'extensions');
    const userDataDir = path.join(root, 'user-data');
    const workspace = path.join(__dirname, 'fixtures', 'workspace');
    const harness = path.join(root, 'harness');
    const extractionDir = path.join(root, 'dotnet-bundle');
    const expectBundledSodium = process.env.CVOLO_E2E_EXPECT_BUNDLED_SODIUM === '1';
    const profileArgs = ['--extensions-dir=' + extensionsDir, '--user-data-dir=' + userDataDir];
    const diagnostics = process.env.CVOLO_E2E_DIAGNOSTICS === '1';
    let generatedWorkspace;

    try {
        for (const directory of [extensionsDir, workspace, harness, path.join(userDataDir, 'User')]) {
            fs.mkdirSync(directory, { recursive: true });
        }

        generatedWorkspace = fs.mkdtempSync(path.join(workspace, 'installed-generated-'));

        fs.writeFileSync(path.join(harness, 'package.json'), JSON.stringify({
            name: 'cvolo-installed-test-harness',
            publisher: 'cvolo-tests',
            version: '0.0.1',
            engines: { vscode: '^1.82.0' }
        }));
        fs.writeFileSync(path.join(userDataDir, 'User', 'settings.json'), JSON.stringify({
            'extensions.autoUpdate': false,
            'extensions.autoCheckUpdates': false,
            'cvolo.debug.logging': diagnostics ? 'on' : 'auto'
        }));

        const vscodeExecutablePath = await downloadAndUnzipVSCode('1.105.1');
        const [cli] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);
        const args = [...profileArgs, '--install-extension', vsix, '--force'];
        // Windows uses the official .cmd launcher; quote every path for cmd.exe.
        const windows = process.platform === 'win32';
        const result = spawnSync(windows ? '"' + cli + '"' : cli,
            windows ? args.map(arg => '"' + arg + '"') : args,
            { shell: windows, stdio: 'inherit', timeout: 120000, windowsHide: true });
        if (result.error || result.status !== 0) {
            throw new Error('VSIX installation failed: ' + (result.error?.message || result.status));
        }

        await runTests({
            vscodeExecutablePath,
            extensionDevelopmentPath: harness,
            extensionTestsPath: path.join(__dirname, 'installed', 'smoke.js'),
            launchArgs: [workspace, ...profileArgs, '--disable-workspace-trust'],
            extensionTestsEnv: {
                CVOLO_INSTALLED_EXTENSIONS_DIR: extensionsDir,
                CVOLO_INSTALLED_GENERATED_WORKSPACE: generatedWorkspace,
                ...(expectBundledSodium ? {
                    DOTNET_BUNDLE_EXTRACT_BASE_DIR: extractionDir,
                    // Do not allow the earlier diagnostic probe or an external
                    // native search path to make the fixed candidate pass.
                    LD_LIBRARY_PATH: ''
                } : {}),
                CVOLO_E2E_DIAGNOSTICS: diagnostics ? '1' : '0',
                ...(process.env.CVOLO_E2E_SODIUM_PROBE === '1' ? {
                    CVOLO_E2E_SODIUM_PROBE: '1',
                    LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH
                } : {}),
                ...(process.env.CVOLO_E2E_PACKAGE_FEED ? {
                    CVOLO_E2E_PACKAGE_FEED: path.resolve(process.env.CVOLO_E2E_PACKAGE_FEED)
                } : {}),
                ...(process.env.CVOLO_E2E_OBSOLETE_PACKAGE_FEED ? {
                    CVOLO_E2E_OBSOLETE_PACKAGE_FEED: path.resolve(process.env.CVOLO_E2E_OBSOLETE_PACKAGE_FEED)
                } : {}),
                ...(process.env.CVOLO_E2E_LSP_COMMIT ? {
                    CVOLO_E2E_LSP_COMMIT: process.env.CVOLO_E2E_LSP_COMMIT,
                    CVOLO_E2E_LSP_VERSION: process.env.CVOLO_E2E_LSP_VERSION,
                    CVOLO_E2E_TOOLING_COMMIT: process.env.CVOLO_E2E_TOOLING_COMMIT,
                    CVOLO_E2E_TOOLING_VERSION: process.env.CVOLO_E2E_TOOLING_VERSION,
                    CVOLO_E2E_TARGET_FRAMEWORK: process.env.CVOLO_E2E_TARGET_FRAMEWORK,
                    CVOLO_E2E_RUNTIME_VERSION: process.env.CVOLO_E2E_RUNTIME_VERSION
                } : {})
            }
        });
        if (expectBundledSodium) assertBundledSodium(extractionDir);
        if (diagnostics && process.env.CVOLO_E2E_LSP_COMMIT) reportServerMetrics(userDataDir);
    } catch (error) {
        // The normal production run can still emit incident logs. Keep the
        // original failure even if there are no logs or reading them fails.
        try {
            reportFailureLogs(userDataDir);
        } catch (logError) {
            console.warn('[installed:failure-log] ' + String(logError));
        }
        throw error;
    } finally {
        // The extension host and its language server must be finished before
        // removing project directories. Windows can still hold directory handles
        // after didClose; wait for process exit and retry asynchronous removal.
        try {
            if (generatedWorkspace) {
                await fs.promises.rm(generatedWorkspace, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
            }
        } finally {
            await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
        }
    }
}

function assertBundledSodium(extractionDir) {
    const rid = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
    const name = process.platform === 'win32' ? 'libsodium.dll' : 'libsodium.so';
    const reference = path.join(__dirname, 'package-fixture', 'bin', 'Release', 'net10.0',
        'runtimes', rid, 'native', name);
    const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const expected = hash(reference);
    assert.ok(fs.existsSync(extractionDir), 'single-file host must use its isolated extraction directory');

    function findNativeFiles(directory) {
        return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) return findNativeFiles(file);
            return entry.isFile() && entry.name === name ? [file] : [];
        });
    }

    const files = findNativeFiles(extractionDir);
    assert.ok(files.length > 0, 'single-file server must extract the bundled native library');
    for (const file of files) {
        assert.equal(hash(file), expected, 'embedded libsodium must match the pinned NuGet native asset');
    }
    console.log('[installed:package:embedded-native] ' + JSON.stringify({
        rid, name, sha256: expected, extractedCopies: files.length
    }));
}

function reportFailureLogs(userDataDir) {
    const directory = path.join(userDataDir, 'User', 'globalStorage', 'cvololang.cvolo-language', 'logs');
    if (!fs.existsSync(directory)) {
        console.warn('[installed:failure-log] no diagnostic directory');
        return;
    }

    const pattern = /^(cvolo-debug-|cvolo-lsp-).*\.log$/;
    for (const name of fs.readdirSync(directory).filter(name => pattern.test(name)).sort()) {
        const lines = fs.readFileSync(path.join(directory, name), 'utf8').split(/\r?\n/);
        const relevant = new Set();
        for (let index = 0; index < lines.length; index++) {
            if (!/installed-package|ParityPackage|CvoloParity\.|DllNotFound|libsodium|blake3|Opening .*failed|\[package-lock\]|\[error\]|exception/i.test(lines[index])) continue;
            for (let nearby = Math.max(0, index - 2); nearby <= Math.min(index + 8, lines.length - 1); nearby++) {
                relevant.add(nearby);
            }
        }

        console.error('[installed:failure-log] ' + name);
        for (const index of [...relevant].sort((a, b) => a - b).slice(-250)) {
            console.error(lines[index]);
        }
        if (relevant.size === 0) console.error(lines.slice(-25).join('\n'));
    }
}

function reportServerMetrics(userDataDir) {
    const logDir = path.join(userDataDir, 'User', 'globalStorage', 'cvololang.cvolo-language', 'logs');
    const reports = [];
    for (const name of fs.readdirSync(logDir).filter(name => /^cvolo-debug-.*\.log$/.test(name)).sort()) {
        const lines = fs.readFileSync(path.join(logDir, name), 'utf8').split(/\r?\n/);
        for (const line of lines) {
            if (line.includes('[metrics] ')) reports.push(line.slice(line.indexOf('[metrics] ')));
        }
    }

    assert.ok(reports.length > 0, 'a graceful shutdown must produce a server metrics report');
    for (const report of reports) console.log('[installed:server-metrics] ' + report);

    const workload = reports.find(report => /\bdidChange=[1-9]\d*/.test(report)
        && /\binteractiveQueryExecutions=[1-9]\d*/.test(report));
    assert.ok(workload, 'expected editor activity and completed timing records in at least one session');
    for (const field of ['publicationGateWaitTotalMs', 'publicationGateHoldTotalMs',
        'interactiveQueryWaitTotalMs', 'interactiveQueryExecutionTotalMs']) {
        assert.ok(workload.includes(field + '='), 'missing server timing metric: ' + field);
    }
}

main().catch(error => {
    console.error('Installed VSIX test failed:', error);
    process.exitCode = 1;
});
