'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const vscode = require('vscode');

const ROUNDS = 24;
const REQUEST_TIMEOUT_MS = 15000;

function percentile(values, fraction) {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 100) / 100;
}

function summarize(samples) {
    const successful = samples.filter(sample => sample.outcome === 'result').map(sample => sample.ms);
    const counts = {};
    for (const sample of samples) {
        counts[sample.outcome] = (counts[sample.outcome] || 0) + 1;
    }

    return {
        count: samples.length,
        outcomes: counts,
        successfulMs: {
            p50: percentile(successful, 0.5),
            p95: percentile(successful, 0.95),
            max: percentile(successful, 1)
        },
        settledMs: {
            p50: percentile(samples.map(sample => sample.ms), 0.5),
            p95: percentile(samples.map(sample => sample.ms), 0.95),
            max: percentile(samples.map(sample => sample.ms), 1)
        }
    };
}

// The production client owns input synchronization. Measure wall-clock request
// latency (including its transport and server scheduling), not compiler CPU time.
async function measureRequest(client, method, params, hasResult) {
    const cancellation = new vscode.CancellationTokenSource();
    const started = performance.now();
    let timer;
    let outcome;
    let error;
    let value;

    try {
        value = await Promise.race([
            client.sendRequest(method, params, cancellation.token),
            new Promise((resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new Error('request watchdog expired: ' + method));
                    cancellation.cancel();
                }, REQUEST_TIMEOUT_MS);
            })
        ]);
        outcome = hasResult(value) ? 'result' : 'empty';
    } catch (failure) {
        if (failure?.code === -32801) {
            outcome = 'contentModified';
        } else if (failure?.code === -32800) {
            outcome = 'cancelled';
        } else if (failure?.code === -32803 && failure?.data?.cvoloKind === 'InputBarrierTimeout') {
            outcome = 'inputBarrierTimeout';
        } else {
            outcome = 'error';
            error = String(failure);
        }
    } finally {
        clearTimeout(timer);
        cancellation.dispose();
    }

    return { method, ms: performance.now() - started, outcome, error, value };
}

async function measureSemanticBurst(client, main, helper, replace, positionOf) {
    const position = positionOf(main, 'ParityValue');
    const textDocument = { uri: main.uri.toString() };
    const at = { textDocument, position: { line: position.line, character: position.character } };
    const operations = [
        {
            method: 'textDocument/definition',
            params: at,
            hasResult: result => Array.isArray(result) ? result.length > 0 : !!result?.uri
        },
        {
            method: 'textDocument/hover',
            params: at,
            hasResult: result => !!result?.contents
        },
        {
            method: 'textDocument/semanticTokens/full',
            params: { textDocument },
            hasResult: result => Array.isArray(result?.data) && result.data.length > 0 && result.data.length % 5 === 0
        }
    ];
    const samples = [];
    const editMs = [];
    const burstStarted = performance.now();
    const dispatch = () => operations.map(operation =>
        measureRequest(client, operation.method, operation.params, operation.hasResult));

    // Requests on both sides of an editor change may legitimately become stale.
    // Do not confuse a quick cancellation with a successful semantic result.
    for (let round = 1; round <= ROUNDS; round++) {
        const before = dispatch();
        const editStarted = performance.now();
        await replace(helper, '\n'.repeat(round + 6) + 'int ParityValue() { return ' + (round + 7) + '; }\n');
        editMs.push(performance.now() - editStarted);
        const after = dispatch();
        samples.push(...await Promise.all([...before, ...after]));
        if (samples.some(sample => sample.outcome === 'error')) break;
    }

    const report = {
        schemaVersion: 1,
        workload: 'cross-file-semantic-burst',
        configuredRounds: ROUNDS,
        completedRounds: editMs.length,
        platform: process.platform,
        totalMs: Math.round(performance.now() - burstStarted),
        editsMs: { p50: percentile(editMs, 0.5), p95: percentile(editMs, 0.95), max: percentile(editMs, 1) },
        requests: Object.fromEntries(operations.map(operation => [
            operation.method,
            summarize(samples.filter(sample => sample.method === operation.method))
        ])),
        errors: samples.filter(sample => sample.outcome === 'error').map(({ method, error }) => ({ method, error }))
    };
    console.log('[installed:performance] ' + JSON.stringify(report));
    assert.deepEqual(report.errors, [], 'semantic burst must not produce unexpected RPC errors');
    assert.equal(samples.length, ROUNDS * operations.length * 2);
    assert.equal(client.isRunning(), true);

    // Recheck all providers against a settled generation. The caller separately
    // verifies the exact latest declaration line, SDK definition and disk text.
    const deadline = performance.now() + 45000;
    while (performance.now() < deadline) {
        const final = await Promise.all(dispatch());
        assert.deepEqual(final.filter(sample => sample.outcome === 'error').map(sample => sample.error), []);
        if (final.every(sample => sample.outcome === 'result')) return;
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    throw new Error('semantic requests did not recover after the edit burst');
}

module.exports = { measureSemanticBurst };
