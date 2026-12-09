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

async function run(api, obsolete = false) {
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

    fs.writeFileSync(path.join(consumer, 'Consumer.cvlproj'), [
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
    const source = 'using ParityPackage;\n\nint Main()\n{\n    return ParityPackage.PackageValue(41);\n}\n';
    fs.writeFileSync(mainPath, source);

    const client = api.getClient();
    assert.ok(client?.isRunning());
    const main = await vscode.workspace.openTextDocument(mainPath);
    await vscode.window.showTextDocument(main);
    const lockPath = path.join(consumer, 'cvolo.lock.json');
    let target;
    try {
        await until(() => fs.existsSync(lockPath), 'real package restore must write cvolo.lock.json');
        console.log('[installed:package] lock created for ' + fixture.PackageId);

        // Lock creation precedes installation; verify the real cache and extraction
        // separately so a restore failure cannot masquerade as a navigation timeout.
        await until(() => {
            const state = packageState(consumer, fixture);
            return state.cachedFiles.includes('.metadata.json')
                && state.cachedFiles.includes(fixture.PackageId + '.cvlib');
        }, 'signed package must be installed in the user package cache');
        console.log('[installed:package] package cached');

        if (obsolete) {
            const diagnostic = await until(() => {
                const errors = vscode.languages.getDiagnostics(main.uri)
                    .filter(item => item.severity === vscode.DiagnosticSeverity.Error);
                const error = errors.find(item => {
                    const code = typeof item.code === 'object' && item.code !== null ? item.code.value : item.code;
                    return code === 'CVLP3024';
                });
                return error || null;
            }, 'incompatible package must appear in Problems');
            assert.ok(diagnostic.message.includes(fixture.PackageId + '@' + fixture.Version));
            assert.ok(diagnostic.message.includes(fixture.ApiFormat));
            assert.ok(diagnostic.message.includes("expected 'cvolo.package-api.v7'"));
            assert.ok(diagnostic.message.includes('Semantic features are unavailable'));
            assert.deepEqual(packageState(consumer, fixture).extractedFiles, []);
            assert.equal(client.isRunning(), true);
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            await until(() => vscode.languages.getDiagnostics(main.uri).length === 0,
                'closing rejected document must clear its diagnostic');
            console.log('[installed:package:obsolete] rejected ' + fixture.PackageId + ' with actionable diagnostic');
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
            clientRunning: client.isRunning()
        }));
        throw error;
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
}

module.exports = { run };
