'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { until, replace } = require('./editor-recovery');
const { providerTokens } = require('./theme-switch');

const source = [
    'struct Point',
    '{',
    '    int X;',
    '    int Y;',
    '}',
    'int Add(int left, int right)',
    '{',
    '    return left + right;',
    '}',
    'int Main()',
    '{',
    '    val sum = Add(10, 20);',
    '    val total = Add(sum, 1);',
    '    return total;',
    '}',
    ''
].join('\n');

function code(diagnostic) {
    const value = diagnostic.code;
    return String(typeof value === 'object' && value !== null ? value.value : value ?? '');
}

function offsets(text, name) {
    return [...text.matchAll(new RegExp('\\b' + name + '\\b', 'g'))].map(match => match.index);
}

async function expectSnapshot(document, text, fragment) {
    const insertion = text.indexOf('    val total');
    const start = fragment ? insertion - fragment.length - 1 : -1;
    const add = offsets(text, 'Add').filter(offset => !fragment || offset < start || offset >= insertion);
    const expectedReferences = add.slice(1);
    const names = ['sum', 'total'];

    // Wait for the new revision's diagnostics, then require exact locations in
    // all three editor providers. A cached reply for the preceding edit is not
    // sufficient: the second Add call and local tokens move after the insertion.
    await until(() => {
        const errors = vscode.languages.getDiagnostics(document.uri)
            .filter(diagnostic => diagnostic.severity === vscode.DiagnosticSeverity.Error);
        if (!fragment) return errors.length === 0;
        return errors.length === 1 && code(errors[0]) === 'CVL4174'
            && document.offsetAt(errors[0].range.start) >= start
            && document.offsetAt(errors[0].range.end) < insertion;
    }, 'localized diagnostic for ' + (fragment || 'restored source'));

    await until(async () => {
        const tokens = await providerTokens(document);
        if (!tokens) return false;
        return names.every(name => {
            const expected = offsets(text, name);
            const actual = tokens.filter(token => token.kind === 'variable'
                && text.slice(token.offset, token.offset + token.length) === name)
                .map(token => token.offset);
            return actual.length === expected.length && actual.every((offset, i) => offset === expected[i]);
        }) && add.every(offset => tokens.some(token => token.offset === offset
            && token.kind === 'function' && token.length === 3));
    }, 'semantic tokens preserved for ' + (fragment || 'restored source'));

    await until(async () => {
        const locations = await vscode.commands.executeCommand('vscode.executeReferenceProvider',
            document.uri, document.positionAt(add[0] + 1));
        if (!locations) return false;
        const actual = locations.filter(location => location.uri.toString() === document.uri.toString())
            .map(location => document.offsetAt(location.range.start))
            .sort((a, b) => a - b);
        // VS Code includes the declaration in its reference-provider request.
        return actual.length === add.length && actual.every((offset, i) => offset === add[i]);
    }, 'references preserved for ' + (fragment || 'restored source'));

    await until(async () => {
        const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', document.uri);
        return (lenses || []).some(lens => lens.range.start.line === document.positionAt(add[0]).line
            && lens.command?.title === expectedReferences.length + ' references');
    }, 'CodeLens count preserved for ' + (fragment || 'restored source'));
}

async function run(api) {
    const workspace = process.env.CVOLO_INSTALLED_GENERATED_WORKSPACE;
    assert.ok(workspace, 'installed runner must own the generated workspace');
    const directory = fs.mkdtempSync(path.join(workspace, 'installed-declarations-'));
    const file = path.join(directory, 'Main.cvl');
    fs.writeFileSync(path.join(directory, 'Recovery.cvlproj'), '<Project Sdk="Cvolo.Sdk" />\n');
    fs.writeFileSync(file, source);
    const document = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(document);
    const client = api.getClient();
    assert.ok(client?.isRunning());

    try {
        await expectSnapshot(document, source, '');
        const fragments = [
            'int[2]',
            'int[2][3]',
            'int[2][3',
            'val int',
            'Box<int, int',
            'Point broken(X: 1,',
            'Add(1,'
        ];
        for (const fragment of fragments) {
            const line = '    ' + fragment;
            const text = source.replace('    val total', line + '\n    val total');
            await replace(document, text);
            await expectSnapshot(document, text, line);
            assert.equal(fs.readFileSync(file, 'utf8'), source, 'edit must remain unsaved');
            assert.equal(api.getClient(), client, 'recovery must not restart the language client');
            console.log('[installed:declaration-recovery] ' + fragment + ' passed');

            await replace(document, source);
            await expectSnapshot(document, source, '');
        }
        if (process.env.CVOLO_E2E_LSP_COMMIT) {
            const fragment = '    Point point(X: 1,)';
            const text = source.replace('    return left + right;', fragment + '\n    return left + right;');
            await replace(document, text);
            const start = text.indexOf(fragment);
            const end = start + fragment.length;
            await until(() => {
                const errors = vscode.languages.getDiagnostics(document.uri)
                    .filter(diagnostic => diagnostic.severity === vscode.DiagnosticSeverity.Error);
                return errors.some(diagnostic => code(diagnostic) === 'CVL4174'
                    && diagnostic.message.includes('field initializer'))
                    && errors.every(diagnostic => document.offsetAt(diagnostic.range.start) >= start
                        && document.offsetAt(diagnostic.range.start) <= end);
            }, 'compact initializer errors stay on the damaged statement');
            await until(async () => {
                const tokens = await providerTokens(document);
                return tokens && tokens.some(token => token.offset === start + 4 && token.kind === 'struct')
                    && offsets(text, 'total').every(offset => tokens.some(token =>
                        token.offset === offset && token.kind === 'variable'));
            }, 'compact initializer preserves type and following local tokens');
            await until(async () => {
                const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', document.uri);
                return (lenses || []).some(lens => lens.range.start.line === document.positionAt(text.indexOf('Add(')).line
                    && lens.command?.title === '2 references');
            }, 'compact initializer preserves Add CodeLens');
            assert.equal(fs.readFileSync(file, 'utf8'), source);
            await replace(document, source);
            await expectSnapshot(document, source, '');
        }
    } finally {
        await replace(document, source);
        assert.equal(await document.save(), true);
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
}

module.exports = { run };
