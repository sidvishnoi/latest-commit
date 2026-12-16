// @ts-check
/** @import { FetchResult, Link, Preferences, QuerySelector, Quota, Snapshot, SnapshotStatus, SortOrder, Target, TokenMode } from "./types" */

const CONFIG = {
	apiBaseUrl: "https://api.github.com",
	staleAfterMs: 15 * 60 * 1000,
	maxConcurrentRequests: 4,
	maxRefSegments: 5,
	markSeenDelayMs: 2000,
};

// a comma only separates when a URL follows, since file names can contain commas
const URL_SEPARATOR = /[\r\n]+|,\s*(?=(?:https?:\/\/|(?:www\.|raw\.)?github))|,\s*$/i;
const OWNER_OR_REPO_NAME = /^[\w.-]+$/;

/** @type {Record<number, "notModified" | "unauthorized" | "notFound" | "noHistory">} */
const RESULT_KIND_BY_STATUS = {
	304: "notModified",
	401: "unauthorized",
	404: "notFound",
	409: "noHistory", // repository with no commits
	422: "notFound",
};

const STORAGE_KEYS = {
	links: "ct:v1:links",
	snapshots: "ct:v1:snapshots",
	preferences: "ct:v1:prefs",
	token: "ct:v1:token",
	previousVisit: "ct:v1:previous-visit",
};

const MESSAGES = {
	/** @type {Record<Exclude<SnapshotStatus, "ok">, [string, string]>} */
	errors: {
		notFound: ["Not found · 404", "Check the URL. If it's private, use a token that can read it."],
		unauthorized: [
			"Token can't read this",
			"Check that it hasn't expired and covers this repo. Showing the last known commit.",
		],
		offline: ["Couldn't reach GitHub", "Showing the last known commit."],
		noHistory: [
			"No commits",
			"Nothing was found for this path. It may have been deleted, or never existed on this ref.",
		],
	},

	addErrors: {
		notFound: "Not added: not found. If it's private, add a token and try again.",
		unauthorized: "Not added: your token can't read this. Check that it hasn't expired and covers this repo.",
		offline: "Not added: couldn't reach GitHub. Try again.",
	},

	/** @type {Record<TokenMode, string>} */
	tokenStorageDescriptions: {
		memory: "kept in memory, gone on reload",
		session: "kept for this session, until the tab closes",
		local: "kept locally on this device",
	},
};

/** @type {QuerySelector} */
const $ = (selector, root = document) => {
	const element = root.querySelector(selector);
	if (!element) {
		throw new Error(`Element not found for selector: "${selector}"`);
	}
	return /** @type {any} */ (element);
};

/**
 * skips identical text, which some screen readers would re-announce in the rate-limit banner
 * @param {Element} element
 * @param {string} text
 */
function setText(element, text) {
	if (element.textContent !== text) {
		element.textContent = text;
	}
}

class TimeFormat {
	static #relativeFormat = new Intl.RelativeTimeFormat("en", { numeric: "always" });
	static #clockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
	static #dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

	/** @type {[Intl.RelativeTimeFormatUnit, number][]} */
	static #UNITS = [
		["year", 31536000],
		["month", 2592000],
		["week", 604800],
		["day", 86400],
		["hour", 3600],
		["minute", 60],
	];

	/** @param {number} time */
	static relative(time) {
		const elapsedSeconds = (Date.now() - time) / 1000;
		for (const [unit, unitSeconds] of TimeFormat.#UNITS) {
			const value = Math.floor(elapsedSeconds / unitSeconds);
			if (value >= 1) {
				const recency = unit === "minute" || unit === "hour" ? "hours" : unit === "day" && value <= 2 ? "days" : "";
				return { text: TimeFormat.#relativeFormat.format(-value, unit), recency };
			}
		}
		return { text: "just now", recency: "hours" };
	}

	/** @param {number} time */
	static clock(time) {
		return TimeFormat.#clockFormat.format(time);
	}

	/** @param {number} time */
	static dateTime(time) {
		return TimeFormat.#dateTimeFormat.format(time);
	}
}

/**
 * @template T
 * @param {T} fallback
 * @param {() => T} task
 * @returns {T}
 */
function tryOr(fallback, task) {
	try {
		return task();
	} catch {
		return fallback;
	}
}

const LinkUrl = {
	/** @param {string} segment */
	_decodeSegment(segment) {
		return tryOr(segment, () => decodeURIComponent(segment));
	},

	/**
	 * @param {string} input
	 * @returns {{ url: string, target: Target }}
	 */
	parse(input) {
		const invalidUrl = new Error("Not a GitHub file, folder, repo, branch or raw URL");

		let address = input.trim();
		if (!/^[a-z]+:\/\//i.test(address)) {
			address = `https://${address}`;
		}
		if (!URL.canParse(address)) {
			throw invalidUrl;
		}

		const url = new URL(address);
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			throw invalidUrl;
		}
		url.protocol = "https:";
		url.username = url.password = url.port = "";

		const host = url.hostname.replace(/^www\./, "");
		const pathParts = url.pathname.split("/").filter(Boolean).map(LinkUrl._decodeSegment);

		/**
		 * @param {string | undefined} owner
		 * @param {string | undefined} repo
		 * @param {Partial<Target>} [location]
		 */
		const buildParsedTarget = (owner, repo, location) => {
			repo = repo?.replace(/\.git$/, "");
			for (const name of [owner, repo]) {
				if (!name || !OWNER_OR_REPO_NAME.test(name) || name === "." || name === "..") {
					throw invalidUrl;
				}
			}
			const target = /** @type {Target} */ ({ owner, repo, ...location });
			return { url: url.href, target };
		};

		/**
		 * @param {string[]} segments
		 * @param {number} minPath
		 */
		const buildUnsplitTarget = (segments, minPath) => {
			if (segments.length <= minPath) {
				throw invalidUrl;
			}
			return buildParsedTarget(pathParts[0], pathParts[1], { segments, minPath });
		};

		if (host === "github.com") {
			const [owner, repo, kind, ...segments] = pathParts;
			if (!kind) {
				return buildParsedTarget(owner, repo);
			}
			if (kind === "tree") {
				return buildUnsplitTarget(segments, 0);
			}
			if (kind === "blob") {
				return buildUnsplitTarget(segments, 1);
			}
			if (kind === "commits") {
				return segments.length ? buildUnsplitTarget(segments, 0) : buildParsedTarget(owner, repo);
			}
		} else if (host === "raw.githubusercontent.com") {
			const segments = pathParts.slice(2);
			const hasRefPrefix = segments[0] === "refs" && ["heads", "tags"].includes(segments[1]);
			return buildUnsplitTarget(hasRefPrefix ? segments.slice(2) : segments, 1);
		}

		throw invalidUrl;
	},

	/** @param {string} text */
	splitInput: (text) =>
		text
			.split(URL_SEPARATOR)
			.map((line) => line.trim())
			.filter(Boolean),

	/** @param {Target} target */
	repoKey: (target) => `${target.owner}/${target.repo}`.toLowerCase(),

	/** @param {Target} target */
	displayPath: (target) => target.path ?? target.segments?.join("/") ?? "",

	/** @param {Target} target */
	targetKey(target) {
		if (target.segments) {
			return `${LinkUrl.repoKey(target)}@?${target.segments.join("/")}`;
		}
		return `${LinkUrl.repoKey(target)}@${target.ref ?? ""}:${target.path ?? ""}`;
	},

	/**
	 * @param {Link[]} links
	 * @param {Target} target
	 */
	isAlreadyTracked(links, target) {
		const key = LinkUrl.targetKey(target);
		return links.some((link) => {
			if (LinkUrl.targetKey(link.target) === key) {
				return true;
			}

			// an unsplit URL has to match a tracked link whose split is already known
			const { ref, path } = link.target;
			return (
				!!target.segments &&
				!!ref &&
				LinkUrl.repoKey(link.target) === LinkUrl.repoKey(target) &&
				[ref, path].filter(Boolean).join("/") === target.segments.join("/")
			);
		});
	},

	/** @param {Link} link */
	shareUrl: (link) => `${location.origin}${location.pathname}#${link.url}`,
};

class BrowserStorage {
	/**
	 * @param {any} link
	 * @returns {link is Link}
	 */
	static isStoredLink(link) {
		return (
			typeof link?.id === "string" &&
			typeof link.url === "string" &&
			link.url.startsWith("https://") &&
			typeof link.target?.owner === "string" &&
			typeof link.target.repo === "string" &&
			(link.target.segments === undefined || Array.isArray(link.target.segments))
		);
	}

	/**
	 * @param {any} snapshot
	 * @returns {snapshot is Snapshot}
	 */
	static isStoredSnapshot(snapshot) {
		return typeof snapshot?.status === "string" && typeof snapshot.checkedAt === "number";
	}

	/**
	 * @param {unknown} mode
	 * @returns {mode is "session" | "local"}
	 */
	static isPersistentTokenMode(mode) {
		return mode === "session" || mode === "local";
	}

	/**
	 * @param {string} key
	 */
	static loadJson(key) {
		return tryOr(null, () => JSON.parse(localStorage.getItem(key) ?? "null"));
	}

	/**
	 * @param {string} key
	 * @param {unknown} value
	 */
	static saveJson(key, value) {
		// private mode or full quota, keep going in memory
		tryOr(undefined, () => localStorage.setItem(key, JSON.stringify(value)));
	}

	/** @returns {Link[]} */
	static loadLinks() {
		const stored = BrowserStorage.loadJson(STORAGE_KEYS.links);
		if (!Array.isArray(stored)) return [];
		return stored.filter(BrowserStorage.isStoredLink);
	}

	/** @returns {Record<string, Snapshot>} */
	static loadSnapshots() {
		const stored = BrowserStorage.loadJson(STORAGE_KEYS.snapshots);
		if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
		return Object.fromEntries(
			Object.entries(stored).filter(([, snapshot]) => BrowserStorage.isStoredSnapshot(snapshot)),
		);
	}

	/** @returns {Preferences} */
	static loadPreferences() {
		const stored = BrowserStorage.loadJson(STORAGE_KEYS.preferences);
		const mode = stored?.tokenMode;
		const sortOrder = stored?.sortOrder;
		return {
			tokenMode: BrowserStorage.isPersistentTokenMode(mode) ? mode : "memory",
			sortOrder: sortOrder === "commit" || sortOrder === "name" ? sortOrder : "added",
			lastViewedAt: typeof stored?.lastViewedAt === "number" ? stored.lastViewedAt : undefined,
		};
	}

	/** @param {TokenMode} mode */
	static _tokenStorageFor(mode) {
		if (mode === "session") {
			return sessionStorage;
		}
		if (mode === "local") {
			return localStorage;
		}
	}

	/** @param {TokenMode} mode */
	static loadToken(mode) {
		return tryOr(undefined, () => this._tokenStorageFor(mode)?.getItem(STORAGE_KEYS.token) ?? undefined);
	}

	/**
	 * @param {TokenMode} mode
	 * @param {string | undefined} token
	 */
	static saveToken(mode, token) {
		// if storage is blocked, the token stays in memory
		tryOr(undefined, () => {
			sessionStorage.removeItem(STORAGE_KEYS.token);
			localStorage.removeItem(STORAGE_KEYS.token);
			if (token) {
				this._tokenStorageFor(mode)?.setItem(STORAGE_KEYS.token, token);
			}
		});
	}

	/**
	 * kept for the tab's session, so that a reload does not count as a new view
	 * @param {number | undefined} lastViewedAt
	 */
	static loadPreviousVisit(lastViewedAt) {
		// if storage is blocked, fall back to the last time the page was left
		return tryOr(lastViewedAt, () => {
			const previous = Number(sessionStorage.getItem(STORAGE_KEYS.previousVisit) ?? lastViewedAt ?? 0);
			sessionStorage.setItem(STORAGE_KEYS.previousVisit, String(previous));
			return previous;
		});
	}
}

class GitHubClient {
	/** @type {Quota | undefined} */
	quota;
	retryAt = 0;
	#activeRequestCount = 0;

	/** @type {((value?: unknown) => void)[]} */
	#queuedResolvers = [];
	#resumeTimer = 0;
	#onChange;
	#onResume;

	/**
	 * @param {string | undefined} token
	 * @param {{ onChange: () => void, onResume: () => void }} events
	 */
	constructor(token, { onChange, onResume }) {
		this.token = token;
		this.#onChange = onChange;
		this.#onResume = onResume;
	}

	pausedUntil() {
		return Math.max(this.retryAt, this.quota?.remaining === 0 ? this.quota.resetAt : 0);
	}

	isPaused() {
		return Date.now() < this.pausedUntil();
	}

	scheduleResume() {
		clearTimeout(this.#resumeTimer);
		if (!this.isPaused()) return;

		this.#resumeTimer = window.setTimeout(
			() => {
				if (this.quota && Date.now() >= this.quota.resetAt) {
					this.quota = undefined;
				}
				this.#onChange();
				this.#onResume();
				this.fetchRateLimit();
			},
			this.pausedUntil() - Date.now() + 500,
		);
	}

	/**
	 * the quota and any pause belonged to the previous token
	 * @param {string | undefined} token
	 */
	setToken(token) {
		this.token = token;
		this.quota = undefined;
		this.retryAt = 0;
		this.scheduleResume();
		this.#onChange();
	}

	/** @param {Quota} quota */
	setQuota(quota) {
		this.quota = quota;
		this.scheduleResume();
		this.#onChange();
	}

	/**
	 * @param {number} limit
	 * @param {number} remaining
	 * @param {number} reset in seconds
	 * @returns {Quota}
	 */
	#toQuota(limit, remaining, reset) {
		return { limit, remaining, resetAt: reset * 1000 };
	}

	/** @param {Headers} headers */
	#readQuota(headers) {
		const [limit, remaining, reset] = ["limit", "remaining", "reset"].map((field) =>
			headers.get(`x-ratelimit-${field}`),
		);
		if (limit === null || remaining === null || reset === null) return;
		this.setQuota(this.#toQuota(+limit, +remaining, +reset));
	}

	/**
	 * @param {string} url
	 * @param {string | undefined} token
	 * @param {string} [etag]
	 */
	#request(url, token, etag) {
		/** @type {Record<string, string>} */
		const headers = {
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
		};
		if (token) {
			headers.Authorization = `Bearer ${token}`;
		}
		if (etag) {
			headers["If-None-Match"] = etag;
		}
		return fetch(url, { headers });
	}

	/**
	 * @param {Target} target
	 * @param {string} [etag]
	 * @returns {Promise<FetchResult>}
	 */
	async #fetchLatest(target, etag) {
		if (this.isPaused()) {
			return { kind: "rateLimited" };
		}

		const url = new URL(`${CONFIG.apiBaseUrl}/repos/${target.owner}/${target.repo}/commits`);
		url.searchParams.set("per_page", "1");
		if (target.ref) {
			url.searchParams.set("sha", target.ref);
		}
		if (target.path) {
			url.searchParams.set("path", target.path);
		}

		const token = this.token;
		try {
			const response = await this.#request(url.href, token, etag);
			// an answer for a token that has since changed would overwrite newer state
			if (token !== this.token) {
				return this.#fetchLatest(target, etag);
			}

			this.#readQuota(response.headers);
			const { status } = response;

			if (status in RESULT_KIND_BY_STATUS) {
				return { kind: RESULT_KIND_BY_STATUS[status] };
			}
			if (status === 403 || status === 429) {
				const retryAfterSeconds = Number(response.headers.get("retry-after"));
				if (retryAfterSeconds) {
					this.retryAt = Date.now() + retryAfterSeconds * 1000;
					this.scheduleResume();
					this.#onChange();
				}
				if (retryAfterSeconds || response.headers.get("x-ratelimit-remaining") === "0") {
					return { kind: "rateLimited" };
				}
				return { kind: token ? "unauthorized" : "notFound" };
			}
			if (!response.ok) {
				return { kind: "offline" };
			}

			const [latest] = await response.json();
			if (!latest) {
				return { kind: "noHistory" };
			}
			return {
				kind: "ok",
				commit: {
					sha: latest.sha,
					message: latest.commit.message.split("\n")[0],
					committedAt: latest.commit.committer.date,
					htmlUrl: latest.html_url,
					etag: response.headers.get("etag") ?? undefined,
				},
			};
		} catch {
			return { kind: "offline" };
		}
	}

	// this endpoint does not count against the quota
	async fetchRateLimit(token = this.token) {
		try {
			const response = await this.#request(`${CONFIG.apiBaseUrl}/rate_limit`, token);
			if (!response.ok) {
				return { status: response.status };
			}

			const { limit, remaining, reset } = (await response.json()).resources.core;
			const quota = this.#toQuota(limit, remaining, reset);
			if (token === this.token) {
				this.setQuota(quota);
			}
			return { quota };
		} catch {
			return { status: 0 };
		}
	}

	/**
	 * @template T
	 * @param {() => Promise<T>} task
	 * @returns {Promise<T>}
	 */
	async enqueue(task) {
		if (this.#activeRequestCount >= CONFIG.maxConcurrentRequests) {
			await new Promise((resolve) => this.#queuedResolvers.push(resolve));
		} else {
			this.#activeRequestCount++;
		}

		try {
			return await task();
		} finally {
			const resumeNext = this.#queuedResolvers.shift();
			if (resumeNext) {
				resumeNext();
			} else {
				this.#activeRequestCount--;
			}
		}
	}

	/**
	 * branch names can contain slashes, so try the shortest ref first
	 * @param {Target} target
	 * @param {string} [etag] only used once the target is resolved
	 * @returns {Promise<{ target: Target, result: FetchResult }>}
	 */
	async resolveTarget(target, etag) {
		const { owner, repo, segments, minPath = 0 } = target;
		if (!segments) {
			return { target, result: await this.#fetchLatest(target, etag) };
		}

		/** @type {{ target: Target, result: FetchResult } | undefined} */
		let noHistory;
		/** @type {FetchResult | undefined} */
		let failed;
		const longestRef = Math.min(segments.length - minPath, CONFIG.maxRefSegments);

		for (let refLength = 1; refLength <= longestRef; refLength++) {
			const candidate = {
				owner,
				repo,
				ref: segments.slice(0, refLength).join("/"),
				path: segments.slice(refLength).join("/") || undefined,
			};

			const result = await this.#fetchLatest(candidate);
			if (result.kind === "ok") {
				return { target: candidate, result };
			}
			if (["rateLimited", "offline", "unauthorized"].includes(result.kind)) {
				return { target, result };
			}
			if (result.kind === "noHistory") {
				noHistory ??= { target: candidate, result };
			} else {
				failed ??= result;
			}
		}
		return noHistory ?? { target, result: /** @type {FetchResult} */ (failed) };
	}
}

class Tracker {
	links = BrowserStorage.loadLinks();
	snapshots = BrowserStorage.loadSnapshots();
	preferences = BrowserStorage.loadPreferences();
	previousVisitAt = BrowserStorage.loadPreviousVisit(this.preferences.lastViewedAt);

	/** @type {Map<string, string>} link id to the commit last seen before it changed */
	modifiedLinks = new Map();

	/** @type {Map<string, Promise<void>>} */
	pendingRefreshes = new Map();
	#saveTimer = 0;
	#onChange;

	/**
	 * @param {{ onChange: () => void }} events
	 */
	constructor({ onChange }) {
		this.#onChange = onChange;

		this.github = new GitHubClient(BrowserStorage.loadToken(this.preferences.tokenMode), {
			onChange,
			onResume: () => this.refreshStaleLinks(),
		});

		for (const link of this.links) {
			const sha = this.snapshots[link.id]?.sha;
			if (sha && sha !== link.seenSha) {
				this.modifiedLinks.set(link.id, link.seenSha ?? "");
			}
		}
	}

	#saveNow() {
		clearTimeout(this.#saveTimer);
		this.#saveTimer = 0;
		BrowserStorage.saveJson(STORAGE_KEYS.links, this.links);
		BrowserStorage.saveJson(STORAGE_KEYS.snapshots, this.snapshots);
	}

	scheduleSave() {
		this.#saveTimer ||= window.setTimeout(() => this.#saveNow(), 300);
	}

	savePreferences() {
		BrowserStorage.saveJson(STORAGE_KEYS.preferences, this.preferences);
	}

	saveToken() {
		BrowserStorage.saveToken(this.preferences.tokenMode, this.github.token);
	}

	recordVisit() {
		this.preferences.lastViewedAt = Date.now();
		this.savePreferences();
		if (this.#saveTimer) {
			this.#saveNow();
		}
	}

	/** @param {string | undefined} id */
	findLink(id) {
		return this.links.find((link) => link.id === id);
	}

	/** @param {string | undefined} id */
	markSeen(id) {
		const link = this.findLink(id);
		const sha = link && this.snapshots[link.id]?.sha;
		if (!link || !sha || link.seenSha === sha) return;

		link.seenSha = sha;
		this.scheduleSave();
	}

	/** @returns {Link[]} the links in the chosen order, leaving the stored order alone */
	sortedLinks() {
		const { sortOrder } = this.preferences;
		if (sortOrder === "added") return this.links;

		/** @param {Link} link */
		const committedAt = (link) => Date.parse(this.snapshots[link.id]?.committedAt ?? "") || 0;
		/** @param {Link} link */
		const name = ({ target }) => `${LinkUrl.repoKey(target)}/${LinkUrl.displayPath(target)}`;

		return this.links.toSorted(
			sortOrder === "commit" ? (a, b) => committedAt(b) - committedAt(a) : (a, b) => name(a).localeCompare(name(b)),
		);
	}

	/** @param {Link} link */
	removeLink(link) {
		const index = this.links.indexOf(link);
		this.links.splice(index, 1);
		delete this.snapshots[link.id];
		this.modifiedLinks.delete(link.id);
		this.scheduleSave();
	}

	/**
	 * @param {Link} link
	 * @param {FetchResult} result
	 */
	applyResult(link, result) {
		if (result.kind === "rateLimited") return;

		const previousSnapshot = this.snapshots[link.id];
		const now = Date.now();
		const carriedOver = { ...previousSnapshot, checkedAt: now };
		/** @type {Snapshot} */
		let nextSnapshot;

		if (result.kind === "ok") {
			nextSnapshot = { ...result.commit, checkedAt: now, status: "ok" };
		} else if (result.kind === "notModified") {
			nextSnapshot = { ...carriedOver, status: "ok" };
		} else if (result.kind === "offline") {
			nextSnapshot = { ...carriedOver, checkedAt: previousSnapshot?.checkedAt ?? 0, status: "offline" };
		} else if (result.kind === "noHistory") {
			// the old commit and its etag go too, there is nothing left to show or revalidate
			nextSnapshot = { checkedAt: now, status: "noHistory" };
		} else {
			nextSnapshot = { ...carriedOver, status: result.kind };
		}

		this.snapshots[link.id] = nextSnapshot;

		if (nextSnapshot.sha && nextSnapshot.sha !== previousSnapshot?.sha) {
			if (!link.seenSha) {
				link.seenSha = nextSnapshot.sha;
			} else if (nextSnapshot.sha !== link.seenSha && !this.modifiedLinks.has(link.id)) {
				this.modifiedLinks.set(link.id, link.seenSha);
			}
		}

		this.scheduleSave();
	}

	/** @param {Link} link */
	refreshLink(link) {
		if (this.github.isPaused()) {
			return Promise.resolve();
		}

		let refreshPromise = this.pendingRefreshes.get(link.id);
		if (refreshPromise) {
			return refreshPromise;
		}

		refreshPromise = this.github
			.enqueue(async () => {
				if (!this.links.includes(link)) return;
				const etag = this.snapshots[link.id]?.etag;
				const { target, result } = await this.github.resolveTarget(link.target, etag);
				link.target = target;
				if (this.links.includes(link)) {
					this.applyResult(link, result);
				}
			})
			.finally(() => {
				this.pendingRefreshes.delete(link.id);
				this.#onChange();
			});

		this.pendingRefreshes.set(link.id, refreshPromise);
		this.#onChange();
		return refreshPromise;
	}

	refreshAllLinks() {
		for (const link of this.links) {
			this.refreshLink(link);
		}
	}

	refreshStaleLinks() {
		for (const link of this.links) {
			const snapshot = this.snapshots[link.id];
			if (!snapshot || Date.now() - snapshot.checkedAt > CONFIG.staleAfterMs) {
				this.refreshLink(link);
			}
		}
	}
}

class SeenRowObserver {
	/** @type {Map<Element, number>} */
	#seenTimers = new Map();
	#onSeen;
	#observer = new IntersectionObserver(
		(entries) => {
			for (const { target, intersectionRatio } of entries) {
				if (!(target instanceof HTMLElement)) {
					continue;
				}
				if (intersectionRatio >= 0.5) {
					this.#startTimer(target);
				} else {
					this.#stopTimer(target);
				}
			}
		},
		{ threshold: 0.5 },
	);

	/** @param {(row: HTMLElement) => void} onSeen */
	constructor(onSeen) {
		this.#onSeen = onSeen;
	}

	/** @param {HTMLElement} row */
	watch(row) {
		this.#observer.observe(row);
		row.addEventListener("pointerenter", () => this.#onSeen(row));
		row.addEventListener("focusin", () => this.#onSeen(row));
	}

	/** @param {Element} row */
	unwatch(row) {
		this.#observer.unobserve(row);
		this.#stopTimer(row);
	}

	// re-observing makes the observer report the row's current visibility again
	/** @param {Element} row */
	rewatch(row) {
		this.#observer.unobserve(row);
		this.#observer.observe(row);
	}

	stopTimers() {
		for (const row of this.#seenTimers.keys()) {
			this.#stopTimer(row);
		}
	}

	/** @param {Element} row */
	#stopTimer(row) {
		clearTimeout(this.#seenTimers.get(row));
		this.#seenTimers.delete(row);
	}

	/** @param {HTMLElement} row */
	#startTimer(row) {
		this.#stopTimer(row);
		if (document.visibilityState !== "visible") return;
		this.#seenTimers.set(
			row,
			window.setTimeout(() => this.#onSeen(row), CONFIG.markSeenDelayMs),
		);
	}
}

class LinkList {
	/** @type {Map<string, HTMLElement>} */
	#rows = new Map();

	/** @type {string | undefined} */
	#renderedLayout;
	#renderFrame = 0;
	#reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
	#tracker;
	#seenObserver;
	#onRender;
	#onEmptied;

	/**
	 * @param {Tracker} tracker
	 * @param {SeenRowObserver} seenObserver
	 * @param {{ onRender: () => void, onEmptied: () => void }} events
	 */
	constructor(tracker, seenObserver, { onRender, onEmptied }) {
		this.#tracker = tracker;
		this.#seenObserver = seenObserver;
		this.#onRender = onRender;
		this.#onEmptied = onEmptied;

		$("main").addEventListener("click", (event) => this.#onClick(event));
		$("main").addEventListener("keydown", (event) => this.#onKeydown(event));

		// a popover closes on Escape and outside clicks, but not when focus tabs away
		document.addEventListener("focusin", (event) => {
			const menu = document.querySelector(".menu:popover-open");
			if (!(menu instanceof HTMLElement) || !(event.target instanceof Node)) return;
			if (!menu.parentElement?.contains(event.target)) {
				menu.hidePopover();
			}
		});

		const sortSelect = $("select#sort");
		sortSelect.value = tracker.preferences.sortOrder;
		sortSelect.addEventListener("change", () => {
			tracker.preferences.sortOrder = /** @type {SortOrder} */ (sortSelect.value);
			tracker.savePreferences();
			this.render();
		});

		$("button#refresh-all").addEventListener("click", () => this.#refreshAndAnnounce(tracker.links.slice()));
	}

	scheduleRender() {
		this.#renderFrame ||= requestAnimationFrame(() => this.render());
	}

	render() {
		cancelAnimationFrame(this.#renderFrame);
		this.#renderFrame = 0;

		const update = () => {
			this.#renderList();
			this.#renderPageControls();
			this.#onRender();
		};

		// only rows being added, removed or moved are worth animating
		const layout = this.#tracker
			.sortedLinks()
			.map((link) => `${link.id} ${this.#tracker.modifiedLinks.has(link.id)}`)
			.join();
		const changed = this.#renderedLayout !== undefined && layout !== this.#renderedLayout;
		this.#renderedLayout = layout;

		if (changed && !this.#reducedMotion.matches && document.startViewTransition) {
			document.startViewTransition(update);
		} else {
			update();
		}
	}

	rewatchAll() {
		for (const row of this.#rows.values()) {
			this.#seenObserver.rewatch(row);
		}
	}

	/** @param {Link} link */
	#createRow(link) {
		const row = $("li.row", document.importNode($("template#row").content, true));
		row.dataset.id = link.id;

		const linkId = `link-${link.id}`;
		$(".link", row).id = linkId;
		$(".compare", row).setAttribute("aria-describedby", linkId);
		$(".refresh", row).setAttribute("aria-labelledby", `refresh-label ${linkId}`);
		$(".more-button", row).setAttribute("aria-labelledby", `more-label ${linkId}`);
		$(".menu", row).id = `menu-${link.id}`;
		$(".more-button", row).setAttribute("popovertarget", `menu-${link.id}`);
		row.style.setProperty("--transition-name", `row-${link.id}`);

		this.#rows.set(link.id, row);
		this.#seenObserver.watch(row);
		return row;
	}

	/**
	 * @param {HTMLElement} row
	 * @param {Link} link
	 */
	#updateRow(row, link) {
		const { target } = link;
		const snapshot = this.#tracker.snapshots[link.id];
		const busy = this.#tracker.pendingRefreshes.has(link.id);
		const name = `${target.owner}/${target.repo}`;

		$("a.link", row).href = link.url;
		setText($(".repo", row), name);
		setText($(".ref", row), target.ref ? ` (${target.ref})` : "");
		const path = LinkUrl.displayPath(target);
		setText($(".path", row), path ? ` · ${path}` : "");

		// a new commit has to be on screen again before it counts as seen
		const newSha = snapshot?.sha ?? "";
		if (row.dataset.sha !== newSha) {
			row.dataset.sha = newSha;
			this.#seenObserver.rewatch(row);
		}

		const commit = $(".commit", row);
		commit.hidden = !snapshot?.sha;

		const sha = $("a.sha", row);
		setText(sha, snapshot?.sha?.slice(0, 7) ?? "");
		if (snapshot?.htmlUrl?.startsWith("https://github.com/")) {
			sha.href = snapshot.htmlUrl;
		}

		setText($(".message", row), snapshot?.message ?? "");

		const compare = $("a.compare", row);
		const baseSha = this.#tracker.modifiedLinks.get(link.id);
		compare.hidden = !baseSha || !snapshot?.sha || baseSha === snapshot.sha;
		if (!compare.hidden) {
			compare.href = `https://github.com/${name}/compare/${baseSha}...${snapshot?.sha}`;
		}

		const age = $(".age", row);
		const committedAt = Date.parse(snapshot?.committedAt ?? "");
		const commitAge = Number.isNaN(committedAt) ? undefined : TimeFormat.relative(committedAt);
		let placeholder = "Not loaded yet";
		if (snapshot?.status === "noHistory") {
			placeholder = "No commits";
		} else if (snapshot?.status === "notFound" && !snapshot.sha) {
			placeholder = "Never loaded";
		}
		// a <time> must hold a date, so there is none for the placeholders
		if (commitAge) {
			const time = age.querySelector("time") ?? document.createElement("time");
			if (!age.contains(time)) {
				age.replaceChildren(time);
			}
			setText(time, commitAge.text);
			time.dateTime = String(snapshot?.committedAt);
			time.title = TimeFormat.dateTime(committedAt);
		} else {
			setText(age, placeholder);
		}
		age.className = `age ${commitAge?.recency ?? ""}`;

		const button = $("button.refresh", row);
		const checked = snapshot?.checkedAt ? `checked ${TimeFormat.relative(snapshot.checkedAt).text}` : "not checked yet";
		button.disabled = this.#tracker.github.isPaused();
		button.classList.toggle("spin", busy);
		button.title = checked[0].toUpperCase() + checked.slice(1);
		row.setAttribute("aria-busy", String(busy));

		const error = $(".error", row);
		const status = snapshot?.status ?? "ok";
		error.hidden = status === "ok";
		if (status !== "ok") {
			error.className = `error ${status}`;
			setText($("strong", error), MESSAGES.errors[status][0]);
			setText($("span", error), MESSAGES.errors[status][1]);
		}
	}

	#renderList() {
		const focused = /** @type {HTMLElement | null} */ (document.activeElement);
		const ids = new Set(this.#tracker.links.map((link) => link.id));

		for (const [id, row] of this.#rows) {
			if (ids.has(id)) {
				continue;
			}
			this.#seenObserver.unwatch(row);
			row.remove();
			this.#rows.delete(id);
		}

		const links = this.#tracker.sortedLinks();
		this.#renderSection("#modified", links, true);
		this.#renderSection("#unchanged", links, false);

		// moving a row in the DOM drops focus
		if (focused?.isConnected && document.activeElement !== focused) {
			focused.focus();
		}
	}

	/**
	 * @param {"#modified" | "#unchanged"} section
	 * @param {Link[]} sortedLinks
	 * @param {boolean} isModified
	 */
	#renderSection(section, sortedLinks, isModified) {
		const container = $(`${section} .rows`);
		const links = sortedLinks.filter((link) => this.#tracker.modifiedLinks.has(link.id) === isModified);
		links.forEach((link, index) => {
			const row = this.#rows.get(link.id) ?? this.#createRow(link);
			this.#updateRow(row, link);
			if (container.children[index] !== row) {
				container.insertBefore(row, container.children[index] ?? null);
			}
		});
		$(section).hidden = !links.length;
	}

	#renderPageControls() {
		const { github, links, previousVisitAt, pendingRefreshes } = this.#tracker;
		const paused = github.isPaused();
		const { quota } = github;
		/** @param {Quota} quota */
		const requestCount = (quota) => `${quota.remaining} / ${quota.limit} requests`;

		const banner = $("#banner");
		banner.hidden = !paused;
		if (paused) {
			const count = quota ? ` · ${requestCount(quota)}` : "";
			const hint = github.token ? "" : " A token raises the limit to 5,000 an hour.";
			setText($("strong", banner), `Rate limit reached${count}`);
			setText(
				$("span", banner),
				`Refreshing is paused until ${TimeFormat.clock(github.pausedUntil())}. Cached commits stay visible.${hint}`,
			);
		}

		const quotaLine = $("#quota");
		setText(quotaLine, quota ? `${requestCount(quota)} left, resets ${TimeFormat.clock(quota.resetAt)}` : "");
		quotaLine.classList.toggle("spent", quota?.remaining === 0);

		const lastViewed = $("#last-viewed");
		lastViewed.hidden = !previousVisitAt;
		if (previousVisitAt) {
			setText(lastViewed, `Last visited ${TimeFormat.relative(previousVisitAt).text}`);
			lastViewed.title = TimeFormat.dateTime(previousVisitAt);
		}

		const empty = !links.length;
		$(".toolbar").hidden = empty;
		const refreshAllButton = $("button#refresh-all");
		refreshAllButton.disabled = paused;
		refreshAllButton.classList.toggle("spin", pendingRefreshes.size > 0);
		$("#empty").hidden = !empty;
	}

	/** @param {Link[]} links */
	async #refreshAndAnnounce(links) {
		const announcer = $("#announcer");

		// emptied first so that the same outcome is announced again
		announcer.textContent = "";
		const previousShas = links.map((link) => this.#tracker.snapshots[link.id]?.sha);
		await Promise.all(links.map((link) => this.#tracker.refreshLink(link)));
		// the banner announces the rate limit, and unfetched links would count as unchanged
		if (this.#tracker.github.isPaused()) return;

		const failed = links.filter((link) => this.#tracker.snapshots[link.id]?.status !== "ok");
		const updated = links.filter((link, index) => {
			const snapshot = this.#tracker.snapshots[link.id];
			return snapshot?.status === "ok" && snapshot.sha !== previousShas[index];
		});

		if (links.length === 1) {
			const [{ id, target }] = links;
			const status = this.#tracker.snapshots[id]?.status ?? "ok";
			const outcome = status !== "ok" ? MESSAGES.errors[status][0] : updated.length ? "new commit" : "no new commits";
			announcer.textContent = `${target.owner}/${target.repo}: ${outcome}`;
		} else {
			const failures = failed.length ? `, ${failed.length} failed` : "";
			announcer.textContent = `Refreshed ${links.length} links: ${updated.length} with new commits${failures}`;
		}
	}

	/** @param {Link} link */
	#removeLink(link) {
		// focus moves to whichever row is next on screen
		const rows = [...document.querySelectorAll("li.row")];
		const index = rows.indexOf(/** @type {HTMLLIElement} */ (this.#rows.get(link.id)));
		const neighbour = rows[index + 1] ?? rows[index - 1];
		this.#tracker.removeLink(link);
		this.render();
		if (neighbour) {
			$(".more-button", neighbour).focus();
		} else {
			this.#onEmptied();
		}
	}

	/** @param {Event} event */
	async #onClick(event) {
		if (!(event.target instanceof Element)) return;
		const button = event.target.closest("button[data-action]");
		if (!button) return;

		const id = button.closest(".row").dataset.id;
		const link = this.#tracker.findLink(id);
		if (!link) return;
		const { action } = button.dataset;

		if (action === "refresh") {
			this.#refreshAndAnnounce([link]);
		}
		if (action === "remove") {
			this.#removeLink(link);
		}
		if (action === "share") {
			const label = $("span", button);
			try {
				await navigator.clipboard.writeText(LinkUrl.shareUrl(link));
				label.textContent = "Link copied";
			} catch {
				label.textContent = "Copy failed";
			}
			setTimeout(() => {
				label.textContent = "Copy share link";
				const menu = button.closest(".menu");
				if (menu.matches(":popover-open")) {
					menu.hidePopover();
				}
			}, 1200);
		}
	}

	/** @param {KeyboardEvent} event */
	#onKeydown(event) {
		if (!(event.target instanceof Element)) return;
		const more = event.target.closest(".more");
		if (!more?.querySelector(".menu:popover-open")) return;

		const items = [...more.querySelectorAll("button[data-action]")];
		const focusedIndex = items.findIndex((item) => item === event.target);

		if (event.key === "ArrowDown") {
			items[(focusedIndex + 1) % items.length].focus();
		} else if (event.key === "ArrowUp") {
			items[(focusedIndex <= 0 ? items.length : focusedIndex) - 1].focus();
		} else {
			return;
		}

		event.preventDefault();
	}
}

class AddForm {
	input = $("input#add-url");
	#form = $("form#add");

	/** @type {Promise<boolean> | undefined} */
	#pendingBatch;
	#tracker;
	#onChange;

	/**
	 * @param {Tracker} tracker
	 * @param {() => void} onChange
	 */
	constructor(tracker, onChange) {
		this.#tracker = tracker;
		this.#onChange = onChange;

		this.#form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const lines = LinkUrl.splitInput(this.input.value);
			if (lines.length && (await this.#addLinks(lines))) {
				this.input.value = "";
			}
		});

		// an input would silently join pasted lines into one
		this.input.addEventListener("paste", (event) => {
			const lines = LinkUrl.splitInput(event.clipboardData?.getData("text") ?? "");
			if (lines.length < 2) return;
			event.preventDefault();
			if (!this.input.readOnly) {
				this.#addLinks(lines);
			}
		});

		window.addEventListener("hashchange", () => this.trackSharedUrl());
	}

	// a shared link carries the URL to track in its hash
	async trackSharedUrl() {
		const sharedUrl = location.hash.slice(1);
		if (!sharedUrl) return;

		// dropped from the address bar so that a reload doesn't add it again
		history.replaceState(null, "", location.pathname + location.search);
		if (!(await this.#addLinks([sharedUrl]))) {
			this.input.value = sharedUrl;
		}
	}

	/**
	 * @param {string} urlText
	 * @param {Set<string>} batchKeys keys already in this submit
	 * @returns {Promise<{ message: string, link?: Link, result?: FetchResult }>}
	 */
	async #prepareLink(urlText, batchKeys) {
		/** @type {ReturnType<typeof LinkUrl.parse>} */
		let parsed;

		try {
			parsed = LinkUrl.parse(urlText);
		} catch (error) {
			return { message: /** @type {Error} */ (error).message };
		}

		const key = LinkUrl.targetKey(parsed.target);
		if (batchKeys.has(key) || LinkUrl.isAlreadyTracked(this.#tracker.links, parsed.target)) {
			return { message: "Already tracked" };
		}
		batchKeys.add(key);

		const link = { id: crypto.randomUUID(), url: parsed.url, target: parsed.target };
		const { target, result } = await this.#tracker.github.enqueue(() =>
			this.#tracker.github.resolveTarget(parsed.target),
		);
		link.target = target;

		if (result.kind === "notFound" || result.kind === "unauthorized" || result.kind === "offline") {
			return { message: MESSAGES.addErrors[result.kind] };
		}
		return { message: "Added", link, result };
	}

	/** @param {string[]} lines */
	async #addLinks(lines) {
		// one batch at a time since they share the form and its results, and an idle form starts right away
		while (this.#pendingBatch) {
			await this.#pendingBatch;
		}
		this.#pendingBatch = this.#addBatch(lines);
		try {
			return await this.#pendingBatch;
		} finally {
			this.#pendingBatch = undefined;
		}
	}

	/** @param {string[]} lines */
	async #addBatch(lines) {
		const button = $("button", this.#form);
		const results = $("#add-results");

		button.disabled = true;
		this.input.readOnly = true;
		results.replaceChildren();

		const batchKeys = new Set();
		const outcomes = await Promise.all(lines.map((line) => this.#prepareLink(line, batchKeys)));
		let allAdded = true;

		outcomes.forEach(({ message, link, result }, index) => {
			// two different URLs can resolve to the same target
			if (link && LinkUrl.isAlreadyTracked(this.#tracker.links, link.target)) {
				message = "Already tracked";
				link = undefined;
			}

			if (link) {
				this.#tracker.links.push(link);
				if (result) {
					this.#tracker.applyResult(link, result);
				}
			} else {
				allAdded = false;
			}

			const item = document.createElement("li");
			item.className = link ? "" : "failed";
			item.textContent = `${lines[index]}: ${message}`;
			results.append(item);
		});

		button.disabled = false;
		this.input.readOnly = false;
		this.#tracker.scheduleSave();
		this.#onChange();
		return allAdded;
	}
}

class TokenDialog {
	#dialog = $("dialog#token-dialog");
	#form = $("form#token-form");
	#tokenInput = $("input#token-input");
	#statusMessage = $("#token-message");
	#storageModeSelect = $("select#token-mode");
	#tracker;
	#onChange;

	/**
	 * @param {Tracker} tracker
	 * @param {() => void} onChange
	 */
	constructor(tracker, onChange) {
		this.#tracker = tracker;
		this.#onChange = onChange;

		this.#openOnClick("#token-open");
		this.#openOnClick("#banner-token");

		// the body fills the dialog, so a click on the dialog itself landed on the backdrop
		this.#dialog.addEventListener("click", (event) => {
			if (event.target === this.#dialog) {
				this.#dialog.close();
			}
		});
		this.#dialog.addEventListener("close", () => {
			this.#tokenInput.value = "";
		});

		// password managers offer to fill and save password fields, so mask a text field where CSS can
		if (CSS.supports("-webkit-text-security", "disc")) {
			this.#tokenInput.type = "text";
		}

		this.#storageModeSelect.value = tracker.preferences.tokenMode;

		this.#form.addEventListener("submit", (event) => {
			event.preventDefault();
			this.#submit();
		});
		this.#storageModeSelect.addEventListener("change", () => {
			tracker.preferences.tokenMode = /** @type {TokenMode} */ (this.#storageModeSelect.value);
			tracker.savePreferences();
			tracker.saveToken();
			onChange();
		});

		$("#token-clear").addEventListener("click", () => this.#clear());
	}

	/** @param {string} selector */
	#openOnClick(selector) {
		$(selector).addEventListener("click", () => {
			this.#statusMessage.textContent = "";
			this.#dialog.showModal();
		});
	}

	render() {
		const { token } = this.#tracker.github;
		const { tokenMode } = this.#tracker.preferences;

		const description = token ? MESSAGES.tokenStorageDescriptions[tokenMode] : "optional";
		setText($("#token-note"), `· ${description}`);
		$("#banner-token").hidden = !!token;
		setText($("#token-open"), token ? "Manage" : "Add token");

		$("#token-use").hidden = !!token;
		$("#token-clear").hidden = !token;
		// a saved token has to be cleared before another can be typed
		this.#tokenInput.readOnly = !!token;
		// only the type prefix, never any of the secret; legacy hex tokens have none
		const prefix = token?.match(/^(github_pat_|gh[pousr]_)/)?.[0];
		const savedText = prefix ? `${prefix}•••• saved` : "Token saved";
		this.#tokenInput.placeholder = token ? savedText : "github_pat_…";
	}

	async #submit() {
		const { github } = this.#tracker;
		const token = this.#tokenInput.value.trim();
		if (!token) return;

		this.#statusMessage.textContent = "Checking…";
		const { status, quota } = await github.fetchRateLimit(token);
		if (!quota) {
			this.#statusMessage.textContent =
				status === 401 ? "Token rejected" : "Could not check the token with GitHub. Not saved.";
			return;
		}

		github.setToken(token);
		this.#tracker.saveToken();
		github.setQuota(quota);
		this.#tokenInput.value = "";
		this.#statusMessage.textContent = "Token accepted";
		this.#tracker.refreshAllLinks();
	}

	#clear() {
		const { github } = this.#tracker;
		github.setToken(undefined);
		this.#tracker.saveToken();

		this.#statusMessage.textContent = "Token cleared";
		this.#tokenInput.focus();

		github.fetchRateLimit();
	}
}

function main() {
	const scheduleRender = () => linkList.scheduleRender();
	const tracker = new Tracker({ onChange: scheduleRender });
	const seenObserver = new SeenRowObserver((row) => tracker.markSeen(row.dataset.id));
	const addForm = new AddForm(tracker, scheduleRender);
	const tokenDialog = new TokenDialog(tracker, scheduleRender);
	const linkList = new LinkList(tracker, seenObserver, {
		onRender: () => tokenDialog.render(),
		onEmptied: () => addForm.input.focus(),
	});

	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") {
			tracker.recordVisit();
			seenObserver.stopTimers();
		} else {
			linkList.rewatchAll();
			scheduleRender();
			tracker.refreshStaleLinks();
		}
	});

	window.addEventListener("pagehide", () => tracker.recordVisit());
	window.addEventListener("online", () => tracker.refreshStaleLinks());
	setInterval(scheduleRender, 60 * 1000);

	linkList.render();

	// quota first, so that a spent limit pauses before any link is fetched
	tracker.github.fetchRateLimit().then(() => {
		// before the stale links, so that it isn't queued behind them
		addForm.trackSharedUrl();
		tracker.refreshStaleLinks();
	});
}

main();
