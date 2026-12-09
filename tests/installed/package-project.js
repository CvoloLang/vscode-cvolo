'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const path = require('node:path');
const vscode = require('vscode');
const { until, replace, positionOf, definitions } = require('./editor-recovery');

async function packageDefinition(document, identifier, file) {
    return until(async () => {
        const locations = await definitions(document, identifier);
        return locations.find(location => {
            const filePath = location.uri?.fsPath || '';
            return path.basename(filePath) === file
                && filePath.split(path.sep).includes('source')
                && fs.existsSync(filePath);
        });
    }, 'package definition of ' + identifier + ' must resolve to extracted ' + file);
}

function listFiles(directory) {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(directory, entry.name);
        return entry.isDirectory() ? listFiles(file) : [file];
    });
}

function packageState(consumer, fixture) {
    const cache = path.join(os.homedir(), '.cvolo', 'pkg', fixture.PackageId.toLowerCase(), fixture.Version);
    const build = path.join(consumer, '.cvolo', 'build');
    return {
        cache,
        cachedFiles: listFiles(cache).map(file => path.relative(cache, file)),
        extractedFiles: listFiles(build).map(file => path.relative(build, file))
    };
}

function fileHash(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function run(api, obsolete = false, compatiblePackage = null, retryAfterInstall = false) {
    // Restore uses the compiler's real user package cache. Only run in ephemeral
    // CI, with a unique package ID per fixture; never modify a developer's cache.
    assert.equal(process.env.CI, 'true', 'package acceptance requires an ephemeral CI runner');
    const feed = obsolete ? process.env.CVOLO_E2E_OBSOLETE_PACKAGE_FEED : process.env.CVOLO_E2E_PACKAGE_FEED;
    const fixture = JSON.parse(fs.readFileSync(path.join(feed, 'fixture.json'), 'utf8'));
    assert.match(fixture.PackageId, /^CvoloParity\.[a-f0-9]{32}$/);
    assert.equal(fixture.Version, '1.0.0');

    const root = fs.mkdtempSync(path.join(process.env.CVOLO_INSTALLED_GENERATED_WORKSPACE, 'installed-package-'));
    const consumer = path.join(root, 'consumer');
    const localFeed = path.join(root, 'feed');
    fs.mkdirSync(consumer);
    fs.mkdirSync(localFeed);
    fs.copyFileSync(path.join(feed, fixture.Archive), path.join(localFeed, fixture.Archive));

    const projectPath = path.join(consumer, 'Consumer.cvlproj');
    fs.writeFileSync(projectPath, [
        '<Project Sdk="Cvolo.Sdk">',
        '  <PropertyGroup>',
        '    <PackageId>ParityConsumer</PackageId>',
        '    <Version>1.0.0</Version>',
        '    <LocalFeed>../feed</LocalFeed>',
        '  </PropertyGroup>',
        '  <ItemGroup>',
        '    <PackageReference Include="' + fixture.PackageId + '" Version="' + fixture.Version + '" />',
        '  </ItemGroup>',
        '</Project>'
    ].join('\n'));
    const mainPath = path.join(consumer, 'Main.cvl');
    const source = obsolete
        ? 'using ParityPackage;\n\nint LocalValue()\n{\n    return 42;\n}\n\nint Main()\n{\n    val local = LocalValue();\n    return local + ParityPackage.PackageValue(41);\n}\n'
        : 'using ParityPackage;\n\nint Main()\n{\n    return ParityPackage.PackageValue(41);\n}\n';
    fs.writeFileSync(mainPath, source);

    const client = api.getClient();
    assert.ok(client?.isRunning());
    const main = await vscode.workspace.openTextDocument(mainPath);
    await vscode.window.showTextDocument(main);
    const lockPath = path.join(consumer, 'cvolo.lock.json');
    let target;
    const lockEvents = [];
    const channel = client.outputChannel;
    const originalAppendLine = channel.appendLine;
    channel.appendLine = function (value) {
        if (String(value).includes('[client][package-lock]'))
            lockEvents.push(String(value));
        return originalAppendLine.call(this, value);
    };

    try {
        await until(() => fs.existsSync(lockPath), 'real package restore must write cvolo.lock.json');
        console.log('[installed:package] lock created for ' + fixture.PackageId);

        // The candidate publishes its lock only after successful installation.
        // Keep the independent cache wait for the older immutable VSIX, which
        // can publish its lock before installing the package.
        const isPackageCached = () => {
            const state = packageState(consumer, fixture);
            return state.cachedFiles.includes('.metadata.json')
                && state.cachedFiles.includes(fixture.PackageId + '.cvlib');
        };
        if (process.env.CVOLO_E2E_LSP_COMMIT) {
            assert.ok(isPackageCached(), 'candidate lock must not be published before the signed package is installed');
        }
        await until(isPackageCached, 'signed package must be installed in the user package cache');
        console.log('[installed:package] package cached');

        if (obsolete) {
            const manifestUri = vscode.Uri.file(projectPath);
            const expectPackageDiagnostic = () => until(() => {
                const errors = vscode.languages.getDiagnostics(manifestUri)
                    .filter(item => item.severity === vscode.DiagnosticSeverity.Error);
                const error = errors.find(item => {
                    const code = typeof item.code === 'object' && item.code !== null ? item.code.value : item.code;
                    return code === 'CVLP3024';
                });
                return error || null;
            }, 'incompatible package must appear in Problems');
            const diagnostic = await expectPackageDiagnostic();
            const manifestLines = fs.readFileSync(projectPath, 'utf8').split(/\r?\n/);
            const referenceLine = manifestLines.findIndex(line => line.includes('PackageReference Include='));
            assert.equal(diagnostic.range.start.line, referenceLine);
            assert.equal(manifestLines[referenceLine].slice(diagnostic.range.start.character, diagnostic.range.end.character), 'PackageReference');
            assert.ok(!vscode.languages.getDiagnostics(main.uri).some(item => item.message.includes('Partial semantic analysis:')));
            assert.ok(diagnostic.message.includes(fixture.PackageId + '@' + fixture.Version));
            assert.ok(diagnostic.message.includes(fixture.ApiFormat));
            assert.ok(diagnostic.message.includes("expected 'cvolo.package-api.v7'"));
            assert.ok(diagnostic.message.includes('Partial semantic analysis'));
            assert.deepEqual(packageState(consumer, fixture).extractedFiles, []);

            async function expectLocalNavigation(text) {
                const call = main.positionAt(text.lastIndexOf('LocalValue(') + 1);
                const declaration = main.positionAt(text.indexOf('LocalValue('));
                await until(async () => {
                    const results = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', main.uri, call);
                    return (results || []).some(result =>
                        (result.targetUri || result.uri).toString() === main.uri.toString()
                        && (result.targetSelectionRange || result.range).start.isEqual(declaration));
                }, 'local F12 in partial analysis');
                await until(async () => {
                    const results = await vscode.commands.executeCommand('vscode.executeReferenceProvider', main.uri, call);
                    return (results || []).length === 2 && results.every(result => result.uri.toString() === main.uri.toString())
                        && results.some(result => result.range.start.isEqual(declaration))
                        && results.some(result => result.range.start.isEqual(main.positionAt(text.lastIndexOf('LocalValue('))));
                }, 'local references in partial analysis');
                await until(async () => {
                    const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', main.uri);
                    return (lenses || []).some(lens => lens.range.start.line === declaration.line
                        && lens.command?.title === '1 reference (partial)');
                }, 'partial reference count must be labeled');
                const packageTargets = await definitions(main, 'PackageValue');
                assert.deepEqual(packageTargets, [], 'incompatible package must not contribute definitions');
                const rename = await client.sendRequest('textDocument/prepareRename', {
                    textDocument: { uri: main.uri.toString() },
                    position: { line: call.line, character: call.character }
                });
                assert.equal(rename, null, 'rename preparation must be disabled in partial analysis');
            }

            await until(() => vscode.languages.getDiagnostics(main.uri).some(item =>
                item.severity === vscode.DiagnosticSeverity.Warning
                && item.message.includes('Provisional (partial semantic analysis):')
                && item.message.includes('PackageValue')), 'missing package call must be a provisional warning');
            await expectLocalNavigation(source);

            // A real source error must remain an error alongside the package warning.
            const invalid = source.replace('    return local +', '    local = 0;\n    return local +');
            assert.notEqual(invalid, source);
            await replace(main, invalid);
            await until(() => {
                const diagnostics = vscode.languages.getDiagnostics(main.uri);
                return diagnostics.some(item => item.severity === vscode.DiagnosticSeverity.Error
                    && (typeof item.code === 'object' && item.code !== null ? item.code.value : item.code) === 'CVL4011')
                    && diagnostics.some(item => item.severity === vscode.DiagnosticSeverity.Warning
                        && item.message.startsWith('Provisional (partial semantic analysis):'));
            }, 'partial analysis must retain independent immutability errors');
            await replace(main, source);
            await expectLocalNavigation(source);
            const edited = '\n' + source;
            await replace(main, edited);
            await expectLocalNavigation(edited);
            const afterEdit = await expectPackageDiagnostic();
            assert.equal(afterEdit.message, diagnostic.message);
            assert.equal(fs.readFileSync(mainPath, 'utf8'), source);
            assert.equal(api.getClient(), client);
            assert.equal(client.isRunning(), true);

            // The manual retry must be usable while the package remains obsolete.
            // It must neither hide the error nor invalidate the editor overlay.
            assert.equal(client.initializeResult?.capabilities?.experimental?.cvoloPackageAnalysisRetry, true);
            await vscode.commands.executeCommand('cvolo.retryPackageAnalysis');
            await expectLocalNavigation(edited);
            assert.equal((await expectPackageDiagnostic()).message, diagnostic.message);
            assert.equal(main.getText(), edited);
            assert.equal(api.getClient(), client);

            // Simulate a completed package update with a verified cached archive
            // and the lock from the independently restored compatible consumer.
            // Keep the editor overlay open; only the lock watcher should trigger
            // the generation change (no source edit, restart or direct RPC).
            assert.ok(compatiblePackage);
            assert.notEqual(compatiblePackage.fixture.PackageId, fixture.PackageId);
            fs.copyFileSync(compatiblePackage.archivePath, path.join(localFeed, compatiblePackage.fixture.Archive));
            const updatedManifest = fs.readFileSync(projectPath, 'utf8')
                .replace(fixture.PackageId, compatiblePackage.fixture.PackageId);
            if (retryAfterInstall) {
                // Only the unique fixture cache on this ephemeral CI runner is
                // touched. Hold the installation marker to simulate a lock
                // published before the package finishes installing, then
                // restore it unchanged (no signature or hash bypass).
                const cache = packageState(consumer, compatiblePackage.fixture).cache;
                const metadata = path.join(cache, '.metadata.json');
                const held = metadata + '.retry-test-' + crypto.randomUUID();
                fs.renameSync(metadata, held);
                try {
                    fs.writeFileSync(projectPath, updatedManifest);
                    fs.writeFileSync(lockPath, compatiblePackage.lockText);
                    await vscode.commands.executeCommand('cvolo.retryPackageAnalysis');
                    await until(() => vscode.languages.getDiagnostics(manifestUri).some(item =>
                        item.message.includes(compatiblePackage.fixture.PackageId + '@' + compatiblePackage.fixture.Version)
                        && item.message.includes('missing from the local cache')), 'partial analysis must report the new missing package');
                    assert.deepEqual(await definitions(main, 'PackageValue'), []);
                } finally {
                    fs.renameSync(held, metadata);
                }

                const lockBeforeRetry = fs.readFileSync(lockPath);
                await vscode.commands.executeCommand('cvolo.retryPackageAnalysis');
                await packageDefinition(main, 'PackageValue', 'Api.cvl');
                assert.deepEqual(fs.readFileSync(lockPath), lockBeforeRetry, 'manual retry must not rewrite the lock');
            } else {
                fs.writeFileSync(projectPath, updatedManifest);
                const stagedLock = lockPath + '.' + crypto.randomUUID() + '.tmp';
                try {
                    fs.writeFileSync(stagedLock, compatiblePackage.lockText);
                    fs.renameSync(stagedLock, lockPath);
                } finally {
                    fs.rmSync(stagedLock, { force: true });
                }
            }

            // Require proactive recovery, not a graph rebuilt incidentally by
            // a navigation request or another source edit. The host watcher
            // and server reconciliation may both deliver the lock change.
            await until(() => vscode.languages.getDiagnostics(main.uri)
                .every(item => item.severity !== vscode.DiagnosticSeverity.Error
                    && !item.message.startsWith('Provisional (partial semantic analysis):'))
                && vscode.languages.getDiagnostics(manifestUri).length === 0, 'package update must clear source errors, provisional warnings and manifest errors without another semantic request');
            const recoveredTarget = await packageDefinition(main, 'PackageValue', 'Api.cvl');
            assert.ok(recoveredTarget.uri.fsPath.toLowerCase().includes(compatiblePackage.fixture.PackageId.toLowerCase()));
            const declaration = main.positionAt(edited.indexOf('LocalValue('));
            const call = main.positionAt(edited.lastIndexOf('LocalValue(') + 1);
            await until(async () => {
                const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', main.uri);
                return (lenses || []).some(lens => lens.range.start.line === declaration.line
                    && lens.command?.title === '1 reference');
            }, 'recovered reference count must not be partial');
            await until(async () => {
                const rename = await client.sendRequest('textDocument/prepareRename', {
                    textDocument: { uri: main.uri.toString() },
                    position: { line: call.line, character: call.character }
                });
                return rename?.placeholder === 'LocalValue';
            }, 'rename preparation must recover after package update');

            assert.equal(main.getText(), edited, 'dependency refresh must preserve unsaved source');
            assert.equal(fs.readFileSync(mainPath, 'utf8'), source);
            assert.equal(api.getClient(), client, 'dependency refresh must not restart the client');
            assert.equal(client.isRunning(), true);
            await replace(main, source);
            assert.equal(await main.save(), true);

            // Closing a tab may leave its TextDocument cached by VS Code. Test
            // the server's actual didClose contract rather than that cache's timing.
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            await client.sendNotification('textDocument/didClose', { textDocument: { uri: main.uri.toString() } });
            await until(() => vscode.languages.getDiagnostics(main.uri).length === 0
                && vscode.languages.getDiagnostics(manifestUri).length === 0, 'didClose must clear the project diagnostics');
            console.log('[installed:package:obsolete] partial navigation and ' + (retryAfterInstall ? 'manual cache retry' : 'automatic lock recovery') + ' for ' + fixture.PackageId);
            return;
        }

        await until(() => {
            const files = packageState(consumer, fixture).extractedFiles;
            return ['Api.cvl', 'Support.cvl'].every(name =>
                files.some(file => path.basename(file) === name && file.split(path.sep).includes('source')));
        }, 'Sector 5 sources must be extracted');
        console.log('[installed:package] sources extracted');

        target = await packageDefinition(main, 'PackageValue', 'Api.cvl');
    } catch (error) {
        console.error('[installed:package:failure] ' + JSON.stringify({
            error: String(error),
            ...packageState(consumer, fixture),
            diagnostics: vscode.languages.getDiagnostics(main.uri).map(diagnostic => ({
                code: diagnostic.code, message: diagnostic.message
            })),
            clientRunning: client.isRunning(),
            lockEvents
        }));
        throw error;
    } finally {
        channel.appendLine = originalAppendLine;
    }

    const originalSourceHash = fileHash(target.uri.fsPath);
    const packageDocument = await vscode.workspace.openTextDocument(target.uri);
    await vscode.window.showTextDocument(packageDocument);
    const extracted = packageDocument.getText();
    assert.match(extracted, /public int PackageValue\(int value\)/);
    const support = await packageDefinition(packageDocument, 'PackageSupport', 'Support.cvl');
    assert.equal(path.dirname(support.uri.fsPath), path.dirname(target.uri.fsPath));

    // Opening extracted package sources must not replace the consumer's universe.
    await vscode.window.showTextDocument(main);
    await replace(main, 'using System;\n' + source);
    const refreshed = await packageDefinition(main, 'PackageValue', 'Api.cvl');
    assert.equal(refreshed.uri.toString(), target.uri.toString());
    await until(async () => {
        const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider',
            main.uri, positionOf(main, 'PackageValue'));
        return (hovers || []).some(hover => hover.contents.some(content =>
            (typeof content === 'string' ? content : content.value || '').includes('PackageValue')));
    }, 'package hover after SDK closure refresh');

    assert.equal(fs.readFileSync(mainPath, 'utf8'), source);
    assert.equal(fileHash(target.uri.fsPath), originalSourceHash, 'extracted source bytes must remain unchanged');
    assert.equal(client.isRunning(), true);
    await replace(main, source);
    assert.equal(await main.save(), true);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await vscode.window.showTextDocument(packageDocument);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    console.log('[installed:package] restore, extracted source navigation, consumer overlay and closure refresh passed');
    return { fixture, archivePath: path.join(feed, fixture.Archive), lockText: fs.readFileSync(lockPath, 'utf8') };
}

module.exports = { run };
