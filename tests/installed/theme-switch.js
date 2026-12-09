'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { until } = require('./editor-recovery');

async function providerTokens(document) {
    const legend = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokensLegend', document.uri);
    const result = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', document.uri);
    if (!legend || !result?.data?.length) return null;

    assert.equal(result.data.length % 5, 0);
    const tokens = [];
    let line = 0;
    let character = 0;
    for (let i = 0; i < result.data.length; i += 5) {
        const [deltaLine, deltaStart, length, kind, modifiers] = result.data.slice(i, i + 5);
        line += deltaLine;
        character = deltaLine ? deltaStart : character + deltaStart;
        tokens.push({
            offset: document.offsetAt(new vscode.Position(line, character)),
            length,
            kind: legend.tokenTypes[kind],
            modifiers: legend.tokenModifiers.filter((_, index) => modifiers & (1 << index))
        });
    }

    return tokens;
}

async function run(api) {
    const directory = fs.mkdtempSync(path.join(process.env.CVOLO_INSTALLED_GENERATED_WORKSPACE, 'installed-theme-'));
    const file = path.join(directory, 'Main.cvl');
    const source = [
        'struct ThemePoint',
        '{',
        '    int X;',
        '}',
        '',
        'int ThemeValue(int value)',
        '{',
        '    return value;',
        '}',
        '',
        'int Main()',
        '{',
        '    ThemePoint point = ThemePoint { X = 1 };',
        '    return ThemeValue(point.X);',
        '}',
        ''
    ].join('\n');
    fs.writeFileSync(path.join(directory, 'Theme.cvlproj'), '<Project Sdk="Cvolo.Sdk" />\n');
    fs.writeFileSync(file, source);
    const document = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(document);
    const version = document.version;
    const client = api.getClient();
    assert.ok(client?.isRunning());

    const config = vscode.workspace.getConfiguration('workbench');
    const previous = config.inspect('colorTheme')?.globalValue;
    const editorConfig = () => vscode.workspace.getConfiguration('editor', { languageId: 'cvolo', uri: document.uri });
    const themes = [
        ['Default Light+', vscode.ColorThemeKind.Light],
        ['Cvolo Visual Studio 2019 Dark', vscode.ColorThemeKind.Dark],
        ['Default Light Modern', vscode.ColorThemeKind.Light],
        ['Default Dark+', vscode.ColorThemeKind.Dark],
        ['Default Light+', vscode.ColorThemeKind.Light],
        ['Default Dark Modern', vscode.ColorThemeKind.Dark]
    ];

    const expected = [
        [source.indexOf('ThemePoint'), 'ThemePoint', 'struct'],
        [source.indexOf('ThemePoint point'), 'ThemePoint', 'struct'],
        [source.indexOf('point ='), 'point', 'variable'],
        [source.indexOf('ThemeValue(point'), 'ThemeValue', 'function'],
        [source.indexOf('point.X'), 'point', 'variable']
    ];
    let baseline;

    try {
        for (const [theme, kind] of themes) {
            await config.update('colorTheme', theme, vscode.ConfigurationTarget.Global);
            // WorkspaceConfiguration.get reads the snapshot captured by getConfiguration.
            await until(() => vscode.workspace.getConfiguration('workbench').get('colorTheme') === theme
                && vscode.window.activeColorTheme.kind === kind,
                'activate colour theme ' + theme);
            assert.equal(editorConfig().get('semanticHighlighting.enabled'), true,
                'effective semantic highlighting must stay enabled in ' + theme);
            const tokens = await until(async () => {
                const current = await providerTokens(document);
                if (!current) return null;
                return expected.every(([offset, name, tokenKind]) => current.some(token =>
                    token.offset === offset && token.length === name.length && token.kind === tokenKind)) ? current : null;
            }, 'editor semantic provider returns expected symbol kinds in ' + theme);

            // Published releases predate the readonly-occurrence fix.
            if (process.env.CVOLO_E2E_LSP_COMMIT) {
                const occurrences = tokens.filter(token => token.kind === 'variable'
                    && source.slice(token.offset, token.offset + token.length) === 'point');
                assert.equal(occurrences.length, 2);
                assert.ok(occurrences.every(token => token.modifiers.includes('readonly')),
                    'immutable local must be readonly at declaration and use');
                assert.equal(occurrences.filter(token => token.modifiers.includes('declaration')).length, 1);
                const types = tokens.filter(token => token.kind === 'struct'
                    && source.slice(token.offset, token.offset + token.length) === 'ThemePoint');
                assert.ok(types.every(token => !token.modifiers.includes('readonly')),
                    'the local type must not inherit the variable modifier');
            }

            if (!baseline) baseline = tokens;
            else assert.deepEqual(tokens, baseline, 'semantic classification must not change with colour theme');
            assert.equal(document.version, version, 'theme change must not edit the document');
            assert.equal(api.getClient(), client, 'theme change must not restart the language client');
            assert.ok(client.isRunning());
            console.log('[installed:theme] ' + JSON.stringify({ theme, kind, tokens: tokens.length }));
        }
    } finally {
        await config.update('colorTheme', previous, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
}

module.exports = { run, providerTokens };
