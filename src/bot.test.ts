import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { playTurn } from './bot.js';
import { BotClient, type GameSummary, type LegalMovesSnapshot, type PublicGameState } from './client.js';

const game: GameSummary = { gameId: 'g1', seat: 'White', activeSeat: 'White', dicePending: true, version: 4 };
const snapshot: PublicGameState = {
	version: 4,
	dfen: '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1 P',
	activeSeat: 'White',
	dicePending: true,
	clocks: null,
};
const fetched: LegalMovesSnapshot = {
	version: 4,
	dfen: snapshot.dfen,
	dicePending: true,
	legalMoves: { e2e4: { g1f3: {} } },
};
const moveVerdict = { applied: true, version: 5, reason: null };

function stubApi(t: TestContext, ...responses: [request: string, body: unknown][]) {
	const submitted: unknown[] = [];
	t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
		const request = `${init.method} ${new URL(url).pathname}`;
		const response = responses.shift();
		assert.ok(response, `Unexpected request: ${request}`);
		assert.equal(request, response[0]);
		if (init.method === 'POST') submitted.push(JSON.parse(init.body as string));
		return new Response(JSON.stringify(response[1]));
	});
	t.after(() => assert.deepEqual(responses, []));

	return { client: new BotClient({ baseUrl: 'https://bot.invalid', maxRetries: 0 }), submitted };
}

for (const [shape, state] of [['absent', snapshot], ['null', { ...snapshot, legalMoves: null }]] as const) {
	test(`polling fetches and plays the matching tree when legalMoves is ${shape}`, async (t) => {
		const { client, submitted } = stubApi(t,
			['GET /games/g1', state],
			['GET /games/g1/moves', fetched],
			['POST /bot/game/g1/move', moveVerdict],
		);

		await playTurn(client, game, new Set(['g1']));

		assert.deepEqual(submitted, [{ moves: ['e2e4', 'g1f3'] }]);
	});
}

test('polling uses the supplied inline tree without fetching', async (t) => {
	const { client, submitted } = stubApi(t,
		['GET /games/g1', { ...snapshot, legalMoves: { e2e3: {} } }],
		['POST /bot/game/g1/move', moveVerdict],
	);

	await playTurn(client, game, new Set(['g1']));

	assert.deepEqual(submitted, [{ moves: ['e2e3'] }]);
});

test('polling accepts an empty inline or fetched tree as a confirmed pass', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const { client, submitted } = stubApi(t,
		['GET /games/g1', { ...snapshot, legalMoves: {} }],
		['GET /games/g1', snapshot],
		['GET /games/g1/moves', { ...fetched, legalMoves: {} }],
	);
	const seeded = new Set(['g1']);

	await playTurn(client, game, seeded);
	await playTurn(client, game, seeded);

	assert.deepEqual(submitted, []);
	assert.equal(warn.mock.callCount(), 0);
});

for (const [reason, treeResponse] of [
	['older version', { ...fetched, version: 3 }],
	['newer version', { ...fetched, version: 5 }],
	['different DFEN', { ...fetched, dfen: 'different position' }],
	['roll no longer pending', { ...fetched, dicePending: false }],
	['missing tree', { version: 4, dfen: snapshot.dfen, dicePending: true }],
	['null tree', { ...fetched, legalMoves: null }],
] as const) {
	test(`polling skips submission for a fetched response with ${reason}`, async (t) => {
		const warn = t.mock.method(console, 'warn', () => {});
		const { client, submitted } = stubApi(t,
			['GET /games/g1', snapshot],
			['GET /games/g1/moves', treeResponse],
		);

		await playTurn(client, game, new Set(['g1']));

		assert.deepEqual(submitted, []);
		assert.match(String(warn.mock.calls[0]?.arguments[0]), /retrying next poll/);
	});
}

for (const [reason, state] of [
	['version changed', { ...snapshot, version: 5 }],
	['seat changed', { ...snapshot, activeSeat: 'Black' }],
	['roll ended', { ...snapshot, dicePending: false }],
] as const) {
	test(`polling skips the move-tree request when the snapshot has ${reason}`, async (t) => {
		const warn = t.mock.method(console, 'warn', () => {});
		const { client } = stubApi(t, ['GET /games/g1', state]);

		await playTurn(client, game, new Set(['g1']));

		assert.match(String(warn.mock.calls[0]?.arguments[0]), /pending state changed/);
	});
}

test('polling can submit after reading a fresh matching tree on the next poll', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { client, submitted } = stubApi(t,
		['GET /games/g1', snapshot],
		['GET /games/g1/moves', { ...fetched, version: 3 }],
		['GET /games/g1', snapshot],
		['GET /games/g1/moves', fetched],
		['POST /bot/game/g1/move', moveVerdict],
	);
	const seeded = new Set(['g1']);

	await playTurn(client, game, seeded);
	assert.deepEqual(submitted, []);
	await playTurn(client, game, seeded);

	assert.deepEqual(submitted, [{ moves: ['e2e4', 'g1f3'] }]);
});
