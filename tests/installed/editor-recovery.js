'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { measureSemanticBurst } = require('./semantic-burst');

async function until(check, description) {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
        const result = await check();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    throw new Error('Timed out: ' + description);
}

function wholeDocument(document) {
    return new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
}

async function replace(document, text) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, wholeDocument(document), text);
    assert.equal(await vscode.workspace.applyEdit(edit), true, 'editor edit must succeed');
}

function positionOf(document, identifier) {
    const offset = document.getText().indexOf(identifier);
    assert.ok(offset >= 0, 'missing fixture identifier: ' + identifier);
    return document.positionAt(offset + 1);
}

async function definitions(document, identifier) {
    const results = await vscode.commands.executeCommand(
        'vscode.executeDefinitionProvider', document.uri, positionOf(document, identifier));
    return (results || []).map(result => ({
        uri: result.targetUri || result.uri,
        range: result.targetSelectionRange || result.targetRange || result.range
    }));
}

async function expectHelper(main, helper, line) {
    await until(async () => {
        const locations = await definitions(main, 'ParityValue');
        return locations.some(location =>
            location.uri?.toString() === helper.uri.toString() && location.range?.start.line === line);
    }, 'definition must point to latest unsaved helper declaration at line ' + line);
}

async function expectConsole(main) {
    await until(async () => {
        const locations = await definitions(main, 'WriteLine');
        return locations.some(location => /[/\\]System[/\\]Console\.cvl$/i.test(location.uri?.fsPath || ''));
    }, 'new SDK import must resolve Console.WriteLine');
}

async function run(api) {
    const workspace = process.env.CVOLO_INSTALLED_GENERATED_WORKSPACE;
    assert.ok(workspace, 'installed runner must own the generated workspace');
    const directory = fs.mkdtempSync(path.join(workspace, 'installed-parity-'));
    const mainPath = path.join(directory, 'Main.cvl');
    const helperPath = path.join(directory, 'Helper.cvl');
    const mainSource = 'int Main() { return ParityValue(); }\n';
    const helperSource = 'int ParityValue() { return 1; }\n';
    const importedSource = 'using System;\nint Main() { Console.WriteLine("hi"); return ParityValue(); }\n';
    const logs = [];
    let main;
    let helper;
    let restoreLogging = () => {};

    try {
        fs.writeFileSync(path.join(directory, 'Parity.cvlproj'), '<Project Sdk="Cvolo.Sdk" />\n');
        fs.writeFileSync(mainPath, mainSource);
        fs.writeFileSync(helperPath, helperSource);
        main = await vscode.workspace.openTextDocument(mainPath);
        helper = await vscode.workspace.openTextDocument(helperPath);
        await vscode.window.showTextDocument(helper);
        await vscode.window.showTextDocument(main);

        const initialClient = await until(() => {
            const client = api.getClient();
            return client?.isRunning() && client.initializeResult ? client : null;
        }, 'initial client');
        const channel = initialClient.outputChannel;
        const originalAppendLine = channel.appendLine;
        channel.appendLine = function (value) {
            logs.push(String(value));
            return originalAppendLine.call(this, value);
        };
        restoreLogging = () => { channel.appendLine = originalAppendLine; };

        await expectHelper(main, helper, 0);
        for (let revision = 1; revision <= 6; revision++) {
            // Alternate closure rebuilds with body-only edits. The helper is never
            // saved; its declaration location must follow the editor overlay.
            await vscode.window.showTextDocument(helper);
            await replace(helper, '\n'.repeat(revision) + 'int ParityValue() { return ' + (revision + 1) + '; }\n');
            await vscode.window.showTextDocument(main);
            await replace(main, revision % 2 ? importedSource : mainSource);

            const requests = await Promise.allSettled([
                definitions(main, 'ParityValue'),
                vscode.commands.executeCommand('vscode.executeHoverProvider', main.uri, positionOf(main, 'ParityValue')),
                initialClient.sendRequest('textDocument/semanticTokens/full', {
                    textDocument: { uri: main.uri.toString() }
                })
            ]);
            for (const request of requests) {
                if (request.status === 'rejected') {
                    // LSP ContentModified and RequestCancelled are legal during editing.
                    assert.ok([-32801, -32800].includes(request.reason?.code),
                        'unexpected request failure: ' + String(request.reason));
                }
            }

            await expectHelper(main, helper, revision);
            if (revision % 2) await expectConsole(main);
            assert.equal(fs.readFileSync(helperPath, 'utf8'), helperSource, 'helper must still be unsaved');
            assert.equal(fs.readFileSync(mainPath, 'utf8'), mainSource, 'main must still be unsaved');
        }

        await replace(main, importedSource);
        await expectConsole(main);
        await expectHelper(main, helper, 6);
        assert.ok(main.isDirty && helper.isDirty, 'restart must happen with both overlays unsaved');

        // Manual restart is asynchronous. Require a different running client before
        // asserting that VS Code replayed both editor documents into the new session.
        await vscode.commands.executeCommand('cvolo.restartLanguageServer');
        const restarted = await until(() => {
            const client = api.getClient();
            return client && client !== initialClient && client.isRunning() && client.initializeResult ? client : null;
        }, 'restarted client');
        await expectHelper(main, helper, 6);
        await expectConsole(main);
        assert.equal(restarted.isRunning(), true);
        assert.equal(fs.readFileSync(mainPath, 'utf8'), mainSource);
        assert.equal(fs.readFileSync(helperPath, 'utf8'), helperSource);
        assert.deepEqual(logs.filter(line => /Request .* failed|semanticTokens.*fail|lifecycle operation failed/i.test(line)), [],
            'editor recovery must not surface request failures');

        console.log('[installed] cross-file overlays, six import transitions and restart recovery passed');

        // Measure after restart: the same published/candidate workload uses a
        // running production client with no debug logging override.
        await measureSemanticBurst(restarted, main, helper, replace, positionOf);
        await expectHelper(main, helper, 30);
        await expectConsole(main);
        assert.equal(restarted.isRunning(), true);
        assert.equal(fs.readFileSync(mainPath, 'utf8'), mainSource);
        assert.equal(fs.readFileSync(helperPath, 'utf8'), helperSource);
        assert.deepEqual(logs.filter(line => /Request .* failed|semanticTokens.*fail|lifecycle operation failed/i.test(line)), [],
            'semantic burst must not surface request failures');
    } finally {
        restoreLogging();
        // Only generated fixture files are restored and saved. Leave the established
        // host suite's workspace documents and user settings untouched.
        for (const [document, source] of [[main, mainSource], [helper, helperSource]]) {
            if (!document || document.isClosed) continue;
            await replace(document, source);
            assert.equal(await document.save(), true);
            await vscode.window.showTextDocument(document);
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        }
        // The runner deletes generated fixtures after the extension host exits.
    }
}

module.exports = { run, until, replace, positionOf, definitions, expectHelper, expectConsole };
