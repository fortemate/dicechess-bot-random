/**
 * Thin, dependency-free transport client for the Dice Chess Bot API.
 *
 * Uses the built-in `fetch` (Node 18+) — no runtime dependencies. It wraps auth, the
 * REST endpoints, and the resilience patterns a real bot needs (retry with backoff,
 * `Retry-After` handling, and a hook to refresh the token on `401`). Game logic stays
 * out of here: your bot picks moves; this client just moves bytes.
 *
 * Full API reference: https://fortemate.com/
 */

export const DEFAULT_BASE_URL = 'https://api.fortemate.com';

// A descriptive User-Agent. The platform sits behind a CDN whose default bot rules
// reject unidentified clients (Cloudflare error 1010), so every request identifies itself.
export const USER_AGENT = 'dicechess-bot-random/1.0 (+https://github.com/fortemate/dicechess-bot-random)';

export const DEFAULT_TIME_CONTROL = Object.freeze({ Unlimited: {} });

/** A prefix tree of UCI micro-moves; a leaf (`{}`) is a complete legal turn. */
export interface MoveTree {
	[move: string]: MoveTree;
}

export interface GameSummary {
	gameId: string;
	seat: 'White' | 'Black';
	activeSeat: 'White' | 'Black';
	dicePending: boolean;
	version: number;
}

/** Remaining time per side, in milliseconds. `null` on `Unlimited` games. */
export interface Clocks {
	white: number;
	black: number;
}

/**
 * The single-game snapshot (`GET /games/{id}`) — identical to the game stream's `Snapshot.state`
 * and, apart from verification metadata, the webhook envelope's `state`. This models the fields a
 * move-choosing strategy actually needs (position, whose turn, legal moves, clocks); see the API
 * reference for the full wire shape (it also carries `commit`, `seed`, `clientSeeds`, `players`, …).
 */
export interface PublicGameState {
	version: number;
	/** DFEN — the 7th field encodes the pending dice pool as piece letters. */
	dfen: string;
	activeSeat: 'White' | 'Black';
	dicePending: boolean;
	clocks: Clocks | null;
	/** The legal-move tree while `dicePending`; `null`/absent when it was too large to inline —
	 * fetch the uncapped tree with `BotClient.legalMoves` in that case. */
	legalMoves?: MoveTree | null;
}

export type LegalMovesSnapshot = Pick<PublicGameState, 'version' | 'dfen' | 'dicePending' | 'legalMoves'>;

/** Return only a tree computed for the same pending roll. */
export function matchingMoveTree(
	state: LegalMovesSnapshot,
	fetched: LegalMovesSnapshot | null,
): MoveTree | null {
	const tree = fetched?.legalMoves;
	if (
		!Number.isSafeInteger(state.version) ||
		typeof state.dfen !== 'string' ||
		state.dfen.length === 0 ||
		state.dicePending !== true ||
		fetched?.version !== state.version ||
		fetched?.dfen !== state.dfen ||
		fetched?.dicePending !== true ||
		tree == null ||
		typeof tree !== 'object' ||
		Array.isArray(tree)
	) return null;
	return tree;
}

export interface MoveVerdict {
	applied: boolean;
	version: number | null;
	reason: string | null;
}

/** A non-retryable HTTP error (4xx other than 401/429). */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly body: string,
	) {
		super(`HTTP ${status}: ${body}`);
		this.name = 'ApiError';
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface BotClientOptions {
	baseUrl?: string;
	token?: string;
	/** Called when a request gets 401 so a bot can refresh its token. */
	onUnauthorized?: (client: BotClient) => Promise<void>;
	maxRetries?: number;
}

export class BotClient {
	private readonly baseUrl: string;
	token?: string;
	private readonly maxRetries: number;
	private readonly onUnauthorized?: (client: BotClient) => Promise<void>;

	constructor(opts: BotClientOptions = {}) {
		this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
		this.token = opts.token;
		this.maxRetries = opts.maxRetries ?? 5;
		this.onUnauthorized = opts.onUnauthorized;
	}

	// ── identity ─────────────────────────────────────────────────────────────

	async mintAnon(name?: string): Promise<Record<string, unknown>> {
		const query = name ? `?name=${encodeURIComponent(name)}` : '';
		const data = await this.request('POST', `/bot/anon${query}`, undefined, false);
		this.token = data.token as string;
		console.info(`minted anonymous identity ${data.id}`);
		return data;
	}

	/**
	 * Claim a durable identity (survives restarts; the gateway to the ladder and webhooks —
	 * neither works for an anonymous token). `team`/`name` are lowercase slugs, first-come-first-served.
	 * The returned token is shown exactly once by the server; this method does not adopt it onto
	 * `this.token` automatically, since you'll typically run this once and store the value yourself.
	 */
	register(team: string, name: string): Promise<{ token: string; team: string; name: string; id: string }> {
		return this.request('POST', '/bot/register', { team, name }, false) as Promise<{
			token: string;
			team: string;
			name: string;
			id: string;
		}>;
	}

	account(): Promise<Record<string, unknown>> {
		return this.request('GET', '/bot/account');
	}

	/**
	 * Opt a registered bot into the server-paired rating ladder. Passive from here: the server
	 * starts CRN mirror-pair games against other on-ladder bots on its own schedule. Registered
	 * bots only (same restriction as webhooks and token rotation).
	 */
	joinLadder(): Promise<{ onLadder: boolean; glickoRating: number; glickoRd: number }> {
		return this.request('POST', '/bot/ladder/join') as Promise<{
			onLadder: boolean;
			glickoRating: number;
			glickoRd: number;
		}>;
	}

	// ── challenges & games ────────────────────────────────────────────────────

	challenge(team: string, name: string, timeControl: unknown = DEFAULT_TIME_CONTROL): Promise<unknown> {
		return this.request('POST', '/bot/challenge', { team, name, timeControl });
	}

	async myGames(): Promise<GameSummary[]> {
		const data = await this.request('GET', '/bot/games');
		return (data.games as GameSummary[]) ?? [];
	}

	legalMoves(gameId: string): Promise<LegalMovesSnapshot> {
		return this.request('GET', '/games/' + encodeURIComponent(gameId) + '/moves', undefined, false) as Promise<LegalMovesSnapshot>;
	}

	snapshot(gameId: string): Promise<PublicGameState> {
		return this.request('GET', `/games/${encodeURIComponent(gameId)}`, undefined, false) as Promise<PublicGameState>;
	}

	async submitSeed(gameId: string, seed: string): Promise<void> {
		await this.request('POST', `/bot/game/${encodeURIComponent(gameId)}/seed`, { seed });
	}

	submitMove(gameId: string, moves: string[]): Promise<MoveVerdict> {
		return this.request('POST', `/bot/game/${encodeURIComponent(gameId)}/move`, { moves }) as Promise<MoveVerdict>;
	}

	async resign(gameId: string): Promise<void> {
		await this.request('POST', `/bot/game/${encodeURIComponent(gameId)}/resign`);
	}

	/**
	 * Register an HTTPS callback; returns `{ url, secret }`. The server runs an ownership
	 * handshake (it POSTs a nonce to `url`, which your handler must echo — see webhook.ts).
	 * Registered bots only; the `secret` is shown once — store it as DICECHESS_WEBHOOK_SECRET.
	 */
	registerWebhook(url: string): Promise<{ url: string; secret: string }> {
		return this.request('POST', '/bot/webhook', { url }) as Promise<{ url: string; secret: string }>;
	}

	// ── transport ──────────────────────────────────────────────────────────────

	private buildHeaders(body?: unknown, auth = true): Record<string, string> {
		const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
		if (body !== undefined) headers['Content-Type'] = 'application/json';
		if (auth && this.token) headers['Authorization'] = `Bearer ${this.token}`;
		return headers;
	}

	private async handleRetryableStatus(res: Response, attempt: number): Promise<boolean> {
		if (res.status === 401 && this.onUnauthorized && attempt <= this.maxRetries) {
			console.warn('401 Unauthorized — refreshing token');
			await this.onUnauthorized(this);
			return true;
		}
		if (res.status === 429 && attempt <= this.maxRetries) {
			const retryAfter = Number(res.headers.get('Retry-After')) * 1000 || BotClient.backoff(attempt);
			console.warn(`429 Too Many Requests — retrying in ${retryAfter}ms`);
			await sleep(retryAfter);
			return true;
		}
		if (res.status >= 500 && res.status < 600 && attempt <= this.maxRetries) {
			console.warn(`HTTP ${res.status} — retrying`);
			await sleep(BotClient.backoff(attempt));
			return true;
		}
		return false;
	}

	private async request(method: string, path: string, body?: unknown, auth = true, attempt = 1): Promise<any> {
		const url = `${this.baseUrl}${path}`;
		const headers = this.buildHeaders(body, auth);

		let res: Response;
		try {
			res = await fetch(url, {
				method,
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
			});
		} catch (e) {
			if (attempt <= this.maxRetries) {
				await sleep(BotClient.backoff(attempt));
				return this.request(method, path, body, auth, attempt + 1);
			}
			throw e;
		}

		if (res.ok) {
			const text = await res.text();
			return text ? JSON.parse(text) : {};
		}

		const detail = await res.text();
		if (await this.handleRetryableStatus(res, attempt)) {
			return this.request(method, path, body, auth, attempt + 1);
		}
		throw new ApiError(res.status, detail);
	}

	/** Exponential backoff capped at 30s: 1, 2, 4, 8, 16, 30, 30 … (ms). */
	private static backoff(attempt: number): number {
		return Math.min(2 ** (attempt - 1) * 1000, 30_000);
	}
}
