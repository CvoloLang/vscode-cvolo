'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { until, replace, positionOf, definitions, expectHelper, expectConsole } = require('./editor-recovery');
const { measureSemanticBurst } = require('./semantic-burst');

const MODULES = 32;
const FUNCTIONS_PER_MODULE = 16;
const BODY_ROUNDS = 24;
const IMPORT_ROUNDS = 12;

function functionName(module, index) {
    return 'ParityNode' + module + '_' + index;
}

function moduleSource(module) {
    const functions = [];
    for (let index = 0; index < FUNCTIONS_PER_MODULE; index++) {
        const previous = index > 0
            ? functionName(module, index - 1) + '()'
            : module > 0
                ? functionName(module - 1, FUNCTIONS_PER_MODULE - 1) + '()'
                : '0';
        functions.push([
            'public int ' + functionName(module, index) + '()',
            '{',
            '    return ' + previous + ' + 1;',
            '}'
        ].join('\n'));
    }

    return functions.join('\n\n') + '\n';
}

async function expectDefinition(document, identifier, filePattern) {
    await until(async () => {
        const locations = await definitions(document, identifier);
        return locations.some(location => filePattern.test(location.uri?.fsPath || ''));
    }, 'definition of ' + identifier + ' must point to ' + filePattern);
}

async function expectSdk(main) {
    await expectConsole(main);
    await expectDefinition(main, 'Sign', /[/\\]System[/\\]Math[/\\]Int\.cvl$/i);
    await expectDefinition(main, 'Sqrt', /[/\\]System[/\\]Math[/\\]Float\.cvl$/i);
}

async function run(api) {
    const workspace = process.env.CVOLO_INSTALLED_GENERATED_WORKSPACE;
    assert.ok(workspace, 'installed runner must own the generated workspace');
    const directory = fs.mkdtempSync(path.join(workspace, 'installed-large-'));
    const mainPath = path.join(directory, 'Main.cvl');
    const helperPath = path.join(directory, 'Helper.cvl');
    const lastFunction = functionName(MODULES - 1, FUNCTIONS_PER_MODULE - 1);
    const returnExpression = '    return ParityValue() + ' + lastFunction + '();';
    const mainSource = ['int Main()', '{', returnExpression, '}', ''].join('\n');
    // Both math calls and their namespaces exist in published Tooling 0.0.21.2.
    const importedSource = [
        'using System;',
        'using System.Math.Int;',
        'using System.Math.Float;',
        '',
        'int Main()',
        '{',
        '    Console.WriteLine(System.Math.Int.Sign(-5));',
        '    Console.WriteLine(System.Math.Float.Sqrt(25.0f));',
        returnExpression,
        '}',
        ''
    ].join('\n');
    const helperSource = 'int ParityValue()\n{\n    return 1;\n}\n';
    const files = new Map();
    let main;
    let helper;
    let restoreLogging = () => {};

    function write(file, text) {
        fs.writeFileSync(file, text);
        files.set(file, text);
    }

    async function editHelper(line) {
        await replace(helper, '\n'.repeat(line) + [
            'int ParityValue()',
            '{',
            '    return ' + (line + 1) + ';',
            '}',
            ''
        ].join('\n'));
    }

    try {
        fs.writeFileSync(path.join(directory, 'Large.cvlproj'), '<Project Sdk="Cvolo.Sdk" />\n');
        for (let module = 0; module < MODULES; module++) {
            write(path.join(directory, 'Module' + module + '.cvl'), moduleSource(module));
        }

        write(mainPath, mainSource);
        write(helperPath, helperSource);
        main = await vscode.workspace.openTextDocument(mainPath);
        helper = await vscode.workspace.openTextDocument(helperPath);
        await vscode.window.showTextDocument(helper);
        await vscode.window.showTextDocument(main);

        const client = await until(() => {
            const current = api.getClient();
            return current?.isRunning() && current.initializeResult ? current : null;
        }, 'large project client');
        const channel = client.outputChannel;
        const logs = [];
        const originalAppendLine = channel.appendLine;
        channel.appendLine = function (value) {
            logs.push(String(value));
            return originalAppendLine.call(this, value);
        };
        restoreLogging = () => { channel.appendLine = originalAppendLine; };

        await expectHelper(main, helper, 0);
        await expectDefinition(main, lastFunction, new RegExp('[/\\\\]Module' + (MODULES - 1) + '\\.cvl$', 'i'));
        await replace(main, importedSource);
        await expectSdk(main);

        const metadata = {
            projectSourceFiles: files.size,
            generatedFunctions: MODULES * FUNCTIONS_PER_MODULE,
            sdkNamespaces: ['System', 'System.Math.Int', 'System.Math.Float']
        };

        // Measure the warmed body-edit path separately from closure rebuilds.
        await measureSemanticBurst(client, main, helper, replace, positionOf, {
            rounds: BODY_ROUNDS,
            workload: 'large-project-body-edits',
            metadata,
            editRound: editHelper
        });
        await expectHelper(main, helper, BODY_ROUNDS);
        await expectSdk(main);

        // Each round edits both files and toggles the SDK closure. Confirm
        // cross-file navigation on every new revision and SDK navigation on
        // every reimport. Recovery timings include these observable checks,
        // not merely the time to enqueue an editor change.
        await measureSemanticBurst(client, main, helper, replace, positionOf, {
            rounds: IMPORT_ROUNDS,
            workload: 'large-project-closure-transitions',
            metadata,
            editRound: async round => {
                await editHelper(BODY_ROUNDS + round);
                await replace(main, round % 2 ? mainSource : importedSource);
            },
            afterRound: async round => {
                await expectHelper(main, helper, BODY_ROUNDS + round);
                if (round % 2 === 0) await expectSdk(main);
            }
        });
        await expectHelper(main, helper, BODY_ROUNDS + IMPORT_ROUNDS);
        await expectSdk(main);
        assert.equal(client.isRunning(), true);
        for (const [file, source] of files) {
            assert.equal(fs.readFileSync(file, 'utf8'), source, 'editor workload must not write ' + file);
        }

        assert.deepEqual(logs.filter(line => /Request .* failed|semanticTokens.*fail|lifecycle operation failed/i.test(line)), [],
            'large project must not surface request failures');
        console.log('[installed] large project: ' + files.size + ' files, ' + metadata.generatedFunctions + ' generated functions, all recovery checks passed');
    } finally {
        restoreLogging();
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

module.exports = { run };
