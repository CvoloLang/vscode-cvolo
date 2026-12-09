'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const theme = require('../themes/cvolo-vs2019-dark.json');
const manifest = require('../package.json');

test('readonly locals use the parameter color while constants keep their own color', () => {
    const colors = theme.semanticTokenColors;
    assert.equal(colors['variable.readonly:cvolo'], colors['parameter:cvolo']);
    assert.equal(colors['variable:cvolo'], colors['parameter:cvolo']);
    assert.notEqual(colors['variable.cvoloConstant:cvolo'], colors['parameter:cvolo']);
    const scopes = manifest.contributes.semanticTokenScopes.find(item => item.language === 'cvolo').scopes;
    assert.deepEqual(scopes['variable.readonly'], ['variable.other.readwrite.cvolo']);
    assert.deepEqual(scopes['variable.readonly.static'], scopes['variable.cvoloConstant']);
});
