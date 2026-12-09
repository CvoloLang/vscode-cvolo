'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

function fail(message) {
  console.error(`check failed: ${message}`);
  process.exitCode = 1;
}

function readText(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function readJson(relative) {
  try {
    return JSON.parse(readText(relative));
  } catch (error) {
    fail(`${relative} must contain valid JSON: ${error.message}`);
    return {};
  }
}

function sameArray(actual, expected) {
  return Array.isArray(actual)
    && actual.length === expected.length
    && actual.every((value, index) => value === expected[index]);
}

function walkFiles(directory, predicate, output = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    const relative = path.relative(root, absolute).replaceAll(path.sep, '/');

    if (entry.isDirectory()) {
      if (['node_modules', '.git', '.github', '.vscode-test', '.vscode-test-web', 'scripts', 'test', 'tests', 'specs', 'server'].includes(entry.name)) {
        continue;
      }
      walkFiles(absolute, predicate, output);
      continue;
    }

    if (entry.isFile() && predicate(relative)) {
      output.push(relative);
    }
  }

  return output;
}

function collectIncludes(value, output = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectIncludes(item, output);
    return output;
  }

  if (!value || typeof value !== 'object') {
    return output;
  }

  for (const [key, item] of Object.entries(value)) {
    if (key === 'include' && typeof item === 'string') {
      output.push(item);
    }
    collectIncludes(item, output);
  }

  return output;
}

const pkg = readJson('package.json');
const grammar = readJson('syntaxes/cvolo.tmLanguage.json');
const languageConfiguration = readJson('language-configuration.json');
const lock = readJson('package-lock.json');
const extensionSource = readText('extension.js');
const runtimeSource = readText('extension-runtime.js');
const editorIntelligenceSource = readText('editor-intelligence.js');
const editorIntelligenceRuntimeSource = readText('editor-intelligence-runtime.js');
const vscodeIgnore = readText('.vscodeignore');

if (pkg.engines?.vscode !== '^1.82.0') {
  fail('package.json must require VS Code ^1.82.0');
}

if (pkg.dependencies?.['vscode-languageclient'] !== '9.0.1') {
  fail('vscode-languageclient must be pinned to 9.0.1');
}

if (lock.packages?.['']?.dependencies?.['vscode-languageclient'] !== '9.0.1') {
  fail('package-lock root dependency must pin vscode-languageclient 9.0.1');
}

if (lock.packages?.['node_modules/vscode-languageclient']?.version !== '9.0.1') {
  fail('package-lock must resolve vscode-languageclient 9.0.1');
}

if (!sameArray(pkg.extensionKind, ['workspace'])) {
  fail('extensionKind must be exactly ["workspace"]');
}

const virtualWorkspaces = pkg.capabilities?.virtualWorkspaces;
if (virtualWorkspaces?.supported !== false) {
  fail('capabilities.virtualWorkspaces.supported must be false');
}
if (typeof virtualWorkspaces?.description !== 'string' || !virtualWorkspaces.description.trim()) {
  fail('virtualWorkspaces must have a non-empty explanatory description');
}

if (!pkg.activationEvents?.includes('onLanguage:cvolo')) {
  fail('activationEvents must include onLanguage:cvolo');
}

const language = pkg.contributes?.languages?.find(item => item.id === 'cvolo');
if (!language || !language.extensions?.includes('.cvl')) {
  fail('language id cvolo with .cvl extension is required');
}
if (language?.configuration !== './language-configuration.json') {
  fail('cvolo language configuration must be ./language-configuration.json');
}

// A default per-language icon gives .cvl files a Cvolo glyph in the Explorer without
// shipping a custom file icon theme. Both theme variants must be present so the icon
// resolves on light and dark workbench themes.
const languageIcon = language?.icon;
if (!languageIcon || typeof languageIcon.light !== 'string' || typeof languageIcon.dark !== 'string') {
  fail('cvolo language must contribute an icon with light and dark variants');
} else {
  for (const variant of ['light', 'dark']) {
    const iconRelativePath = languageIcon[variant];
    if (!iconRelativePath.startsWith('./images/')) {
      fail(`cvolo language ${variant} icon must live under ./images/`);
    }
    if (!fs.existsSync(path.join(root, iconRelativePath))) {
      fail(`cvolo language ${variant} icon asset is missing: ${iconRelativePath}`);
    }
  }
}
if (pkg.contributes?.iconThemes !== undefined) {
  fail('a default language icon must not introduce a custom file icon theme');
}

const grammarContribution = pkg.contributes?.grammars?.find(item => item.language === 'cvolo');
if (!grammarContribution
    || grammarContribution.scopeName !== 'source.cvolo'
    || grammarContribution.path !== './syntaxes/cvolo.tmLanguage.json') {
  fail('Cvolo grammar contribution must use source.cvolo and ./syntaxes/cvolo.tmLanguage.json');
}
if (grammar.scopeName !== 'source.cvolo') {
  fail('TextMate grammar scopeName must be source.cvolo');
}

for (const include of collectIncludes(grammar)) {
  if (path.posix.isAbsolute(include) || path.win32.isAbsolute(include)) {
    fail(`TextMate grammar include must not be an absolute path: ${include}`);
  }
}

if (languageConfiguration.comments?.lineComment !== '//'
    || !sameArray(languageConfiguration.comments?.blockComment, ['/*', '*/'])) {
  fail('language configuration must define Cvolo line and block comments');
}
if (!Array.isArray(languageConfiguration.brackets) || languageConfiguration.brackets.length === 0) {
  fail('language configuration must define brackets');
}
if (!Array.isArray(languageConfiguration.autoClosingPairs) || languageConfiguration.autoClosingPairs.length === 0) {
  fail('language configuration must define autoClosingPairs');
}

const properties = pkg.contributes?.configuration?.properties ?? {};
const libraryPaths = properties['cvolo.libraryPaths'];
if (!libraryPaths) {
  fail('cvolo.libraryPaths setting is required');
} else {
  if (libraryPaths.type !== 'array' || !sameArray(libraryPaths.default, [])) {
    fail('cvolo.libraryPaths must be an array with default []');
  }
  if (libraryPaths.items?.type !== 'string') {
    fail('cvolo.libraryPaths items must be strings');
  }
  if (libraryPaths.scope !== 'window') {
    fail('cvolo.libraryPaths must have window scope');
  }
  if (typeof libraryPaths.description !== 'string'
      || !libraryPaths.description.includes('loose Cvolo workspaces only')
      || !libraryPaths.description.includes('top-level .cvlib files')
      || !libraryPaths.description.includes('ignored for manifest-backed .cvlproj projects')) {
    fail('cvolo.libraryPaths description must document loose-only top-level directory mounting and manifest-project suppression');
  }
}

const trace = properties['cvolo.trace.server'];
if (!trace) {
  fail('canonical cvolo.trace.server setting is required');
} else {
  if (trace.type !== 'string' || trace.default !== 'off') {
    fail('cvolo.trace.server must be a string with default off');
  }
  if (!sameArray(trace.enum, ['off', 'messages', 'verbose'])) {
    fail('cvolo.trace.server enum must be off/messages/verbose');
  }
}
if (Object.prototype.hasOwnProperty.call(properties, 'cvolo.server.trace')) {
  fail('legacy cvolo.server.trace setting must not be contributed');
}
if (Object.prototype.hasOwnProperty.call(properties, 'cvolo.server.arguments')) {
  fail('VSCode-0 must not contribute generic cvolo.server.arguments');
}

const readonlyInclude = pkg.contributes?.configurationDefaults?.['files.readonlyInclude'];
if (readonlyInclude?.['**/.cvolo/build/**'] !== true) {
  fail('files.readonlyInclude default must mark **/.cvolo/build/** read-only');
}

const languageDefaults = pkg.contributes?.configurationDefaults?.['[cvolo]'];
if (!languageDefaults || typeof languageDefaults !== 'object') {
  fail('package.json must contribute [cvolo] editor defaults');
} else {
  if (languageDefaults['editor.wordBasedSuggestions'] !== 'off') {
    fail('package.json must turn word-based suggestions off for cvolo so only compiler-owned items appear');
  }
  if (languageDefaults['editor.suggest.showWords'] !== false) {
    fail('package.json must turn editor.suggest.showWords off for cvolo');
  }
  if (languageDefaults['editor.semanticHighlighting.enabled'] !== true) {
    fail('package.json must enable editor.semanticHighlighting.enabled for cvolo: the workbench only applies semantic tokens when that value is a boolean, otherwise it defers to the theme and a theme without semanticHighlighting never paints the Language Server tokens');
  }
}

const decorationDefaults = {
  'cvolo.codeLens.references': true,
  'cvolo.codeLens.layout': true,
  'cvolo.codeLens.fields': true,
  'cvolo.codeLens.fieldReferences': false,
  'cvolo.codeLens.fieldLayout': true,
  'cvolo.codeLens.nativeInterop': true,
  'cvolo.inlayHints.types': true,
  'cvolo.inlayHints.parameters': true,
  'cvolo.inlayHints.receiverMutability': true,
  'cvolo.inlayHints.layout': false,
  'cvolo.inlayHints.enumValues': false,
  'cvolo.inlayHints.genericArguments': false
};

for (const [key, expected] of Object.entries(decorationDefaults)) {
  const setting = properties[key];
  if (!setting) {
    fail(`${key} setting is required`);
    continue;
  }
  if (setting.type !== 'boolean' || setting.default !== expected) {
    fail(`${key} must be a boolean with default ${expected}`);
  }
  if (setting.scope !== 'window') {
    fail(`${key} must have window scope`);
  }
  if (typeof setting.description !== 'string' || !setting.description.trim()) {
    fail(`${key} must have a non-empty description`);
  }
}

if (Object.prototype.hasOwnProperty.call(properties, 'cvolo.codeLens.members')) {
  fail('cvolo.codeLens.members must be replaced by cvolo.codeLens.fields/fieldReferences/fieldLayout');
}

// The offset notation is a choice, not a boolean, so it carries its own contract: only the three
// documented words are accepted, because an unknown word would silently keep an old notation.
const offsetFormat = properties['cvolo.layout.offsetFormat'];
if (!offsetFormat) {
  fail('cvolo.layout.offsetFormat setting is required');
} else {
  if (offsetFormat.type !== 'string' || offsetFormat.default !== 'decimal') {
    fail('cvolo.layout.offsetFormat must be a string with default decimal');
  }
  const values = offsetFormat.enum;
  if (!Array.isArray(values) || values.join(',') !== 'decimal,hex,decimalAndHex') {
    fail('cvolo.layout.offsetFormat enum must be decimal/hex/decimalAndHex');
  }
  if (offsetFormat.scope !== 'window') {
    fail('cvolo.layout.offsetFormat must have window scope');
  }
  if (typeof offsetFormat.description !== 'string' || !offsetFormat.description.trim()) {
    fail('cvolo.layout.offsetFormat must have a non-empty description');
  }
}

const layoutViewDefaults = {
  'cvolo.layout.showPaddingPercentage': false,
  'cvolo.layout.autoRefresh': true
};

for (const [key, expected] of Object.entries(layoutViewDefaults)) {
  const setting = properties[key];
  if (!setting) {
    fail(`${key} setting is required`);
    continue;
  }
  if (setting.type !== 'boolean' || setting.default !== expected) {
    fail(`${key} must be a boolean with default ${expected}`);
  }
  if (setting.scope !== 'window') {
    fail(`${key} must have window scope`);
  }
  if (typeof setting.description !== 'string' || !setting.description.trim()) {
    fail(`${key} must have a non-empty description`);
  }
}

// The layout view is a presentation format, so it needs its own language id: without one the editor
// falls back to plain text and the table loses every scope a theme would otherwise colour.
const layoutLanguage = (pkg.contributes?.languages ?? []).find(language => language.id === 'cvolo-layout');
if (!layoutLanguage) {
  fail('cvolo-layout language must be contributed');
} else {
  if (!Array.isArray(layoutLanguage.extensions) || !layoutLanguage.extensions.includes('.cvlayout')) {
    fail('cvolo-layout language must own the .cvlayout extension');
  }
  if (layoutLanguage.configuration !== undefined) {
    fail('cvolo-layout is a generated read-only view and must not claim a language configuration');
  }
  const layoutIcon = layoutLanguage.icon;
  if (!layoutIcon || typeof layoutIcon.light !== 'string' || typeof layoutIcon.dark !== 'string') {
    fail('cvolo-layout language must contribute an icon with light and dark variants');
  } else {
    for (const variant of ['light', 'dark']) {
      const iconRelativePath = layoutIcon[variant];
      if (!iconRelativePath.startsWith('./images/')) {
        fail(`cvolo-layout ${variant} icon must live under ./images/`);
      }
      if (!fs.existsSync(path.join(root, iconRelativePath))) {
        fail(`cvolo-layout ${variant} icon asset is missing: ${iconRelativePath}`);
      }
    }
  }
}

const layoutGrammar = (pkg.contributes?.grammars ?? []).find(grammar => grammar.language === 'cvolo-layout');
if (!layoutGrammar) {
  fail('cvolo-layout grammar must be contributed');
} else {
  if (layoutGrammar.scopeName !== 'source.cvolo-layout') {
    fail('cvolo-layout grammar scopeName must be source.cvolo-layout');
  }
  if (layoutGrammar.path !== './syntaxes/cvolo-layout.tmLanguage.json') {
    fail('cvolo-layout grammar path must be ./syntaxes/cvolo-layout.tmLanguage.json');
  }
}

// The grammar has to name the scopes the viewer actually emits, and it must not carry a colour of its
// own: correctness and readability belong to the reader's theme, including the high contrast ones.
const layoutGrammarPath = path.join(root, 'syntaxes', 'cvolo-layout.tmLanguage.json');
if (!fs.existsSync(layoutGrammarPath)) {
  fail('syntaxes/cvolo-layout.tmLanguage.json must exist');
} else {
  let layoutGrammarSource = '';
  try {
    layoutGrammarSource = fs.readFileSync(layoutGrammarPath, 'utf8');
  } catch {
    fail('syntaxes/cvolo-layout.tmLanguage.json must be readable');
  }

  const scopes = [
    'entity.name.type.cvolo-layout',
    'keyword.other.layout.cvolo-layout',
    'support.constant.target.cvolo-layout',
    'constant.numeric.cvolo-layout',
    'keyword.other.unit.cvolo-layout',
    'markup.heading.cvolo-layout',
    'variable.other.member.cvolo-layout',
    'comment.block.padding.cvolo-layout'
  ];
  for (const scope of scopes) {
    if (!layoutGrammarSource.includes(scope)) {
      fail(`cvolo-layout grammar must scope ${scope}`);
    }
  }
  if (/"#[0-9a-fA-F]{3,8}"/.test(layoutGrammarSource)) {
    fail('cvolo-layout grammar must not hardcode a colour');
  }
  if (!layoutGrammarSource.includes('"scopeName": "source.cvolo-layout"')) {
    fail('cvolo-layout grammar must declare the source.cvolo-layout scope');
  }
}

// Cvolo project files are XML manifests. They get their own language id so they can carry a
// distinct Cvolo icon, and a grammar that defers to the built-in XML grammar for highlighting
// instead of duplicating XML rules here.
const projectLanguage = (pkg.contributes?.languages ?? []).find(language => language.id === 'cvolo-project');
if (!projectLanguage) {
  fail('cvolo-project language must be contributed');
} else {
  if (!Array.isArray(projectLanguage.extensions) || !projectLanguage.extensions.includes('.cvlproj')) {
    fail('cvolo-project language must own the .cvlproj extension');
  }
  const projectIcon = projectLanguage.icon;
  if (!projectIcon || typeof projectIcon.light !== 'string' || typeof projectIcon.dark !== 'string') {
    fail('cvolo-project language must contribute an icon with light and dark variants');
  } else {
    for (const variant of ['light', 'dark']) {
      const iconRelativePath = projectIcon[variant];
      if (!iconRelativePath.startsWith('./images/')) {
        fail(`cvolo-project ${variant} icon must live under ./images/`);
      }
      if (!fs.existsSync(path.join(root, iconRelativePath))) {
        fail(`cvolo-project ${variant} icon asset is missing: ${iconRelativePath}`);
      }
    }
  }
}

const projectGrammar = (pkg.contributes?.grammars ?? []).find(grammar => grammar.language === 'cvolo-project');
if (!projectGrammar) {
  fail('cvolo-project grammar must be contributed');
} else {
  if (projectGrammar.scopeName !== 'source.cvolo-project') {
    fail('cvolo-project grammar scopeName must be source.cvolo-project');
  }
  if (projectGrammar.path !== './syntaxes/cvolo-project.tmLanguage.json') {
    fail('cvolo-project grammar path must be ./syntaxes/cvolo-project.tmLanguage.json');
  }
}

const projectGrammarPath = path.join(root, 'syntaxes', 'cvolo-project.tmLanguage.json');
if (!fs.existsSync(projectGrammarPath)) {
  fail('syntaxes/cvolo-project.tmLanguage.json must exist');
} else {
  let projectGrammarSource = '';
  try {
    projectGrammarSource = fs.readFileSync(projectGrammarPath, 'utf8');
  } catch {
    fail('syntaxes/cvolo-project.tmLanguage.json must be readable');
  }
  if (!projectGrammarSource.includes('"text.xml"')) {
    fail('cvolo-project grammar must defer to the built-in XML grammar (text.xml)');
  }
  if (!projectGrammarSource.includes('"scopeName": "source.cvolo-project"')) {
    fail('cvolo-project grammar must declare the source.cvolo-project scope');
  }
}

const contributedCommands = pkg.contributes?.commands ?? [];
if (!contributedCommands.some(command => command.command === 'cvolo.showTypeLayout' && command.title === 'Cvolo: Show Type Layout')) {
  fail('cvolo.showTypeLayout must be contributed as Cvolo: Show Type Layout');
}
if (contributedCommands.some(command => command.command === 'cvolo.showReferences')) {
  fail('cvolo.showReferences is a CodeLens bridge and must not be contributed as a palette command');
}

const paletteEntries = pkg.contributes?.menus?.commandPalette ?? [];
if (!paletteEntries.some(entry => entry.command === 'cvolo.retryPackageAnalysis' && entry.when === 'editorLangId == cvolo')) {
  fail('cvolo.retryPackageAnalysis must be available for Cvolo editors');
}

if (!paletteEntries.some(entry => entry.command === 'cvolo.showTypeLayout' && entry.when === 'editorLangId == cvolo')) {
  fail('cvolo.showTypeLayout must be available in the command palette for Cvolo editors');
}
if (paletteEntries.some(entry => entry.command === 'cvolo.showReferences')) {
  fail('cvolo.showReferences must not be offered in the command palette');
}

const contextEntries = pkg.contributes?.menus?.['editor/context'] ?? [];
if (!contextEntries.some(entry => entry.command === 'cvolo.showTypeLayout' && entry.when === 'editorLangId == cvolo')) {
  fail('cvolo.showTypeLayout must be offered from the Cvolo editor context menu');
}

if (!/synchronize:\s*\{[^}]*\bconfigurationSection:\s*'cvolo'\s*(?:,|\})/s.test(extensionSource)) {
  fail('the LanguageClient must synchronize the cvolo configuration section so decoration settings need no restart');
}
if (!extensionSource.includes("registerEditorIntelligence(context")) {
  fail('editor intelligence wiring must be registered during activation');
}
if (!editorIntelligenceSource.includes("require('./editor-intelligence-runtime')")) {
  fail('editor-intelligence.js must delegate to editor-intelligence-runtime.js');
}
if (!editorIntelligenceSource.includes('renderLayout(layout, options)')
    || !editorIntelligenceSource.includes('layoutViewOptions()')) {
  fail('editor-intelligence.js must render layouts with the pure runtime formatter and the reader\'s layout settings');
}
if (!editorIntelligenceSource.includes('registerDefinitionProvider')
    || !editorIntelligenceSource.includes('registerHoverProvider')) {
  fail('editor-intelligence.js must register the layout definition and hover providers');
}

if (!editorIntelligenceSource.includes('registerCodeLensProvider')) {
  fail('editor-intelligence.js must register a layout code lens provider for nested Show Layout');
}
if (!editorIntelligenceSource.includes('createLayoutRefresher')
    || !editorIntelligenceSource.includes('generation')
    || !editorIntelligenceSource.includes('onDidChangeTextDocument')
    || !editorIntelligenceSource.includes('onDidChangeConfiguration')
    || !editorIntelligenceSource.includes('onDidChange: layoutChanged.event')) {
  fail('editor-intelligence.js must refresh open layout views, by subject, when the project or settings change');
}
if (!editorIntelligenceSource.includes('LAYOUT_UNAVAILABLE_TEXT')) {
  fail('editor-intelligence.js must show the unavailable state when a subject no longer resolves');
}
if (!/getConfiguration\('cvolo'\)\.get\('layout'/.test(editorIntelligenceSource)) {
  fail('editor-intelligence.js must read the cvolo.layout settings for the viewer');
}
if (!editorIntelligenceSource.includes('sendRequest(TYPE_LAYOUT_REQUEST')) {
  fail('editor-intelligence.js must ask the server for compiler layout facts');
}
if (!/executeCommand\(REFERENCE_PROVIDER_COMMAND/.test(editorIntelligenceSource)) {
  fail('cvolo.showReferences must delegate to the normal reference provider command');
}
if (!/executeCommand\(SHOW_REFERENCES_EDITOR_COMMAND/.test(editorIntelligenceSource)) {
  fail('cvolo.showReferences must open the normal references editor command');
}
if (/parse(Source|Text)\s*\(/.test(editorIntelligenceRuntimeSource)) {
  fail('editor-intelligence-runtime.js must not parse Cvolo source');
}
if (!editorIntelligenceRuntimeSource.includes('LAYOUT_UNAVAILABLE_TEXT')) {
  fail('editor-intelligence-runtime.js must expose the unavailable layout text so the view can show it');
}

for (const relative of ['extension.js', 'editor-intelligence.js', 'editor-intelligence-runtime.js', 'extension-runtime.js']) {
  if (!pkg.scripts?.check?.includes(`node --check ${relative}`)) {
    fail(`package.json check script must syntax check ${relative}`);
  }
}

if (/require\(['"]vscode['"]\)/.test(editorIntelligenceRuntimeSource)) {
  fail('editor-intelligence-runtime.js must be Node-loadable without the VS Code extension-host API');
}

if (!extensionSource.match(/new (?:Cvolo)?LanguageClient\(\s*['"]cvolo['"]/s)) {
  fail('LanguageClient id must be cvolo');
}
if (!extensionSource.match(/documentSelector:\s*\[\{\s*scheme:\s*['"]file['"],\s*language:\s*['"]cvolo['"]\s*\}\]/s)) {
  fail('LanguageClient document selector must target file + cvolo');
}
if (!extensionSource.match(/connectionOptions:\s*\{\s*maxRestartCount:\s*0\s*\}/s)) {
  fail('LanguageClient connectionOptions.maxRestartCount must be 0');
}
if (!extensionSource.includes('cvolo.restartLanguageServer')) {
  fail('restart command wiring is missing');
}
if (!runtimeSource.includes("'cvolo-language-server'")) {
  fail('Language Server PATH fallback is missing');
}
if (!extensionSource.includes("affectsConfiguration('cvolo.server.path')")) {
  fail('cvolo.server.path changes must trigger restart logic');
}
if (!extensionSource.includes("affectsConfiguration('cvolo.libraryPaths')")) {
  fail('cvolo.libraryPaths changes must trigger restart logic');
}
const restartConfigurationKeys = [...extensionSource.matchAll(/affectsConfiguration\(['"]([^'"]+)['"]\)/g)]
  .map(match => match[1]).sort();
const expectedRestartKeys = ['cvolo.debug.logging', 'cvolo.libraryPaths', 'cvolo.server.path'];
if (!sameArray(restartConfigurationKeys, expectedRestartKeys)) {
  fail('only cvolo.server.path, cvolo.libraryPaths and cvolo.debug.logging may have extension-owned configuration restart logic');
}
if (/\.setTrace\s*\(/.test(extensionSource)) {
  fail('extension-owned protocol trace setTrace logic is forbidden');
}
if (extensionSource.includes('--verbose')) {
  fail('protocol trace must not derive Language Server CLI --verbose arguments');
}
if (extensionSource.includes('cvolo.server.trace')) {
  fail('production extension code must not use legacy cvolo.server.trace');
}
if (extensionSource.includes('cvolo.trace.server')) {
  fail('production extension code must leave cvolo.trace.server handling to vscode-languageclient');
}
if (!extensionSource.includes('LifecycleController')) {
  fail('extension must use the serialized LifecycleController');
}

const productionJs = walkFiles(root, relative => relative.endsWith('.js'));
if (productionJs.length < 2) {
  fail('expected extension.js and at least one Node-loadable runtime helper module');
}

const forbidden = [
  /efm-langserver/i,
  /Cvolo\.Compiler\.Tooling/,
  /Cvolo\.Compiler/,
  /Antlr4\.Runtime/,
  /antlr(?:4)?(?:\.runtime|\/runtime|\\runtime)/i,
  /compiler[^\n'"`]*\.dll/i,
  /\bCVL\d{4}\b/
];
const machineSpecificPath = /(?:[A-Za-z]:\\(?:Users|Programming|dev|src)\\|\/(?:home|Users)\/[A-Za-z0-9._-]+\/)/;

for (const relative of productionJs) {
  const source = readText(relative);
  for (const pattern of forbidden) {
    if (pattern.test(source)) {
      fail(`forbidden compiler/prototype/diagnostic reference found in ${relative}: ${pattern}`);
    }
  }
  if (machineSpecificPath.test(source)) {
    fail(`machine-specific absolute development path found in ${relative}`);
  }
}

if (/require\(['"]vscode['"]\)/.test(runtimeSource)) {
  fail('extension-runtime.js must be Node-loadable without the VS Code extension-host API');
}

for (const line of vscodeIgnore.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
  if (/^server\/(?:\*\*?|\*\/\*\*)\/?$/.test(line)) {
    fail('.vscodeignore must not exclude the entire future server/** runtime tree');
  }
}

// The compiler-derived bundled Language Server identity is retired. It must not
// linger anywhere in the extension contract, not even in documentation.
const obsoleteIdentity = /0\.0\.21-alpha\.0/;
for (const relative of [...productionJs, 'package.json', 'README.md', 'server/README.md']) {
  if (fs.existsSync(path.join(root, relative)) && obsoleteIdentity.test(readText(relative))) {
    fail(`obsolete bundled-Language-Server identity literal is still present in ${relative}`);
  }
}

// The bundled Language Server advertises semanticTokensProvider (textDocument/
// semanticTokens/full) backed by the compiler semantic model, so the theme enables
// semantic highlighting and colours the token types the server emits. TextMate
// lexical highlighting stays as the grammar-based fallback.
const semanticScopes = pkg.contributes?.semanticTokenScopes?.find(entry => entry.language === 'cvolo')?.scopes;
for (const [selector, scope] of Object.entries({
  namespace: 'entity.name.type.cvolo',
  'function.cvoloExternFunction': 'support.function.cvolo',
  'variable.cvoloConstant': 'variable.other.constant.cvolo'
})) {
  if (!semanticScopes?.[selector]?.includes(scope)) {
    fail(`semantic token ${selector} must fall back to the active theme's ${scope} scope`);
  }
}
const theme = readJson('themes/cvolo-vs2019-dark.json');
if (theme.semanticHighlighting !== true) {
  fail('the Cvolo theme must enable semanticHighlighting for the bundled Language Server');
}
if (typeof theme.semanticTokenColors !== 'object' || theme.semanticTokenColors === null) {
  fail('the Cvolo theme must define semanticTokenColors for the server token types');
}
for (const tokenType of ['namespace', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'function', 'method', 'operator', 'keyword']) {
  if (!Object.prototype.hasOwnProperty.call(theme.semanticTokenColors, tokenType)) {
    fail(`the Cvolo theme must colour the semantic token type '${tokenType}'`);
  }
}

// A VS Code semantic token selector uses tokenType.modifier:language.
const requiredSemanticSelectors = {
  'function.cvoloExternFunction:cvolo': '#D7A0FF',
  'variable.cvoloConstant:cvolo': '#4FC1FF'
};
const defaultRules = pkg.contributes?.configurationDefaults?.['editor.semanticTokenColorCustomizations']?.rules ?? {};
for (const [selector, colour] of Object.entries(requiredSemanticSelectors)) {
  if (theme.semanticTokenColors?.[selector] !== colour) {
    fail(`semantic token selector ${selector} must use ${colour} in the bundled theme`);
  }
}
if (Object.keys(defaultRules).length > 0) {
  fail('semantic colour defaults must not override the active theme palette');
}
if (theme.semanticTokenColors?.['variable.readonly.static:cvolo'] !== '#4FC1FF') {
  fail('readonly static variables must use a valid semantic-token selector');
}
for (const rules of [defaultRules, theme.semanticTokenColors ?? {}]) {
  for (const selector of Object.keys(rules)) {
    if (/^(function:cvoloExternFunction|variable:cvoloConstant|variable:readonly:static)$/.test(selector)) {
      fail(`invalid semantic modifier selector ${selector}`);
    }
  }
}

// The extension ships an XML-based cvolo-project language (.cvlproj), so the theme
// must colour the XML scopes that grammar emits. Without tag/attribute rules the
// project manifest falls through to the plain editor foreground and looks unhighlighted.
const themeScopes = (theme.tokenColors ?? [])
  .flatMap(entry => (Array.isArray(entry.scope) ? entry.scope : [entry.scope]))
  .filter(scope => typeof scope === 'string');
const themeCoversScope = prefix => themeScopes.some(scope => scope === prefix || scope.startsWith(`${prefix}.`));
for (const xmlScope of ['entity.name.tag', 'entity.other.attribute-name']) {
  if (!themeCoversScope(xmlScope)) {
    fail(`the Cvolo theme must colour the XML '${xmlScope}' scopes emitted by .cvlproj files`);
  }
}
if (typeof pkg.description !== 'string' || !/pre-?release/i.test(pkg.description)) {
  fail('package.json description must present the extension as a pre-release');
}
if (pkg.repository?.url !== 'https://github.com/CvoloLang/vscode-cvolo.git') {
  fail('package.json must declare the vscode-cvolo repository');
}

// Validate the staged bundle, if one is present. Provenance is read from the
// bundle manifest, never from package.json.
const { executableForRid, isKnownRid } = require('../server-platform');
const serverDir = path.join(root, 'server');
const stagedRids = fs.existsSync(serverDir)
  ? fs.readdirSync(serverDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
  : [];

if (stagedRids.length > 0) {
  if (stagedRids.length !== 1) {
    fail(`server/ must contain exactly one staged RID directory, found ${stagedRids.length}: ${stagedRids.join(', ')}`);
  }

  const rid = stagedRids[0];
  const ridDir = path.join(serverDir, rid);

  if (!isKnownRid(rid)) {
    fail(`server/${rid} is not a known Language Server RID`);
  }

  const manifestPath = path.join(ridDir, 'bundle-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    fail(`server/${rid}/bundle-manifest.json is required for a staged bundle`);
  } else {
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      fail(`server/${rid}/bundle-manifest.json must contain valid JSON: ${error.message}`);
    }

    if (manifest && typeof manifest === 'object') {
      if (manifest.schemaVersion !== 2) {
        fail(`server/${rid} manifest schemaVersion must be 2`);
      }
      if (manifest.rid !== rid) {
        fail(`server/${rid} manifest rid must match its directory name`);
      }
      if (typeof manifest.languageServerVersion !== 'string' || !manifest.languageServerVersion) {
        fail(`server/${rid} manifest languageServerVersion must be a concrete value`);
      }
      if (typeof manifest.languageServerCommit !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.languageServerCommit)) {
        fail(`server/${rid} manifest languageServerCommit must be a 40-character lowercase hex commit`);
      }
      if (typeof manifest.toolingVersion !== 'string' || !manifest.toolingVersion) {
        fail(`server/${rid} manifest toolingVersion must be a concrete value`);
      }
      if (typeof manifest.compilerCompatibilityLine !== 'string' || !manifest.compilerCompatibilityLine) {
        fail(`server/${rid} manifest compilerCompatibilityLine must be a concrete value`);
      }
    }

    const executable = executableForRid(rid);
    if (!executable || !fs.existsSync(path.join(ridDir, executable))) {
      fail(`server/${rid} must contain the ${executable || 'expected'} server executable`);
    }
  }

  for (const entry of fs.readdirSync(ridDir, { withFileTypes: true })) {
    if (entry.isDirectory() && isKnownRid(entry.name)) {
      fail(`server/${rid}/${entry.name} is a nested RID directory and is not allowed`);
    }
  }
}

if (!process.exitCode) {
  console.log(`Cvolo.VSCode static checks passed (${productionJs.join(', ')}).`);
}
