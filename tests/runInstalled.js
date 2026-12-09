'use strict';

// Install the exact VSIX into a private profile. Only a tiny test harness is a
// development extension; Cvolo itself is loaded through normal installation.
const fs = require('node:fs');
const os = require('node:os');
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
    const profileArgs = ['--extensions-dir=' + extensionsDir, '--user-data-dir=' + userDataDir];

    try {
        for (const directory of [extensionsDir, workspace, harness, path.join(userDataDir, 'User')]) {
            fs.mkdirSync(directory, { recursive: true });
        }

        fs.writeFileSync(path.join(harness, 'package.json'), JSON.stringify({
            name: 'cvolo-installed-test-harness',
            publisher: 'cvolo-tests',
            version: '0.0.1',
            engines: { vscode: '^1.82.0' }
        }));
        fs.writeFileSync(path.join(userDataDir, 'User', 'settings.json'), JSON.stringify({
            'extensions.autoUpdate': false,
            'extensions.autoCheckUpdates': false,
            'cvolo.debug.logging': 'auto'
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
                ...(process.env.CVOLO_E2E_LSP_COMMIT ? {
                    CVOLO_E2E_LSP_COMMIT: process.env.CVOLO_E2E_LSP_COMMIT
                } : {})
            }
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}

main().catch(error => {
    console.error('Installed VSIX test failed:', error);
    process.exitCode = 1;
});
