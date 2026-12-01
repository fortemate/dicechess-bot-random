/**
 * Hermetic tests for the webhook handler — no network, no live server. The signature is computed
 * exactly as the server does — HMAC-SHA256(secret, "<ts>.<body>") — so a passing test proves the
 * handler would accept a genuine delivery and reject a forged one.
 */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, contextFromEnvelope, handleDelivery, verifySignature } from './webhook.js';
import type { MoveTree } from './client.js';

const SECRET = 'test-secret';
const sign = (secret: string, ts: string, body: string) =>
	createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
const now = () => String(Math.floor(Date.now() / 1000));

test('valid signature passes', () => {
	const ts = now();
	const body = '{"hello":true}';
	assert.ok(verifySignature(SECRET, ts, body, sign(SECRET, ts, body)));
});

test('tampered body fails', () => {
	const ts = now();
	const sig = sign(SECRET, ts, '{"hello":true}');
	assert.equal(verifySignature(SECRET, ts, '{"hello":false}', sig), false);
});

test('stale timestamp fails', () => {
	const ts = String(Math.floor(Date.now() / 1000) - 3600);
	assert.equal(verifySignature(SECRET, ts, 'x', sign(SECRET, ts, 'x')), false);
});

test('missing pieces fail', () => {
	assert.equal(verifySignature(SECRET, undefined, 'x', 'y'), false);
	assert.equal(verifySignature(SECRET, 'not-a-number', 'x', 'y'), false);
});

test('signatures with mismatched lengths or invalid encoding fail safely without throwing', () => {
	const ts = now();
	const body = '{"hello":true}';

	// Short signature
	assert.equal(verifySignature(SECRET, ts, body, 'a1b2c3'), false);

	// Long signature
	assert.equal(verifySignature(SECRET, ts, body, 'a'.repeat(128)), false);

	// Multi-byte UTF-8 character signature with length matching hex length
	const multibyteSig = 'a'.repeat(63) + '😀';
	assert.doesNotThrow(() => {
		assert.equal(verifySignature(SECRET, ts, body, multibyteSig), false);
	});
});

test('verification echoes the nonce', async () => {
	const raw = JSON.stringify({ type: 'verification', nonce: 'abc123' });
	const { status, body } = await handleDelivery({}, raw, SECRET);
	assert.equal(status, 200);
	assert.deepEqual(body, { nonce: 'abc123' });
});

test('a signed turn returns a legal root-to-leaf path', async () => {
	const tree: MoveTree = { e2e4: { g1f3: {}, b1c3: {} }, d2d4: { d4d5: {} } };
	const raw = JSON.stringify({ type: 'yourTurn', gameId: 'g1', seat: 'White', state: { legalMoves: tree } });
	const ts = now();
	const headers = { [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: sign(SECRET, ts, raw) };
	const { status, body } = await handleDelivery(headers, raw, SECRET);
	assert.equal(status, 200);
	let node: MoveTree = tree;
	for (const move of body.moves as string[]) {
		assert.ok(move in node);
		node = node[move];
	}
	assert.deepEqual(node, {}, 'path must end at a leaf');
});

test('a bad signature is rejected', async () => {
	const raw = JSON.stringify({ type: 'yourTurn', gameId: 'g1', seat: 'White', state: { legalMoves: {} } });
	const headers = { [TIMESTAMP_HEADER]: now(), [SIGNATURE_HEADER]: 'deadbeef' };
	const { status } = await handleDelivery(headers, raw, SECRET);
	assert.equal(status, 401);
});

test('contextFromEnvelope carries dfen, clocks, and the seat through — not just legalMoves', () => {
	const envelope = {
		seat: 'Black' as const,
		state: {
			dfen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1 NBK',
			clocks: { white: 295000, black: 300000 },
			legalMoves: { e2e4: {} },
		},
	};
	const ctx = contextFromEnvelope(envelope, { e2e4: {} });
	assert.equal(ctx.dfen, envelope.state.dfen, 'the position must reach the strategy, not just the move tree');
	assert.deepEqual(ctx.clocks, { white: 295000, black: 300000 }, 'remaining time must reach the strategy');
	assert.equal(ctx.activeSeat, 'Black');
	assert.deepEqual(ctx.legalMoves, { e2e4: {} });
});

test('contextFromEnvelope defaults sensibly when state is missing (e.g. the fetched-tree fallback path)', () => {
	const ctx = contextFromEnvelope({ seat: 'White' }, { d2d4: {} });
	assert.equal(ctx.dfen, '');
	assert.equal(ctx.clocks, null, 'Unlimited games (and missing data) must read as null, not throw');
	assert.deepEqual(ctx.legalMoves, { d2d4: {} });
});

for (const inline of [undefined, null]) {
	test('signed delivery validates fetched moves with inline ' + inline, async (t) => {
		const state = { version: 4, dfen: 'position', dicePending: true, legalMoves: inline };
		let result: unknown;
		const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(result)));
		const raw = JSON.stringify({ type: 'yourTurn', gameId: 'g1', seat: 'White', state });
		const ts = now();
		const headers = { [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: sign(SECRET, ts, raw) };
		const deliver = () => handleDelivery(headers, raw, SECRET, 'https://bot.invalid');
		const fresh = { ...state, legalMoves: { e2e4: {} } };

		result = fresh;
		assert.deepEqual(await deliver(), { status: 200, body: { moves: ['e2e4'] } });
		result = { ...fresh, legalMoves: {} };
		assert.deepEqual(await deliver(), { status: 200, body: { moves: [] } });
		for (const unusable of [
			{ ...fresh, version: 3 },
			{ ...fresh, dfen: 'other position' },
			{ ...fresh, dicePending: false },
			{ ...fresh, legalMoves: undefined },
			{ ...fresh, legalMoves: null },
		]) {
			result = unusable;
			const response = await deliver();
			assert.equal(response.status, 409);
			assert.equal(Object.hasOwn(response.body, 'moves'), false);
		}
		fetch.mock.mockImplementation(async () => new Response('{}', { status: 503 }));
		assert.deepEqual(await deliver(), { status: 502, body: { error: 'move tree fetch failed' } });
	});
}
