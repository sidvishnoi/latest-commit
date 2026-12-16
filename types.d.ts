export type Target = {
	owner: string;
	repo: string;
	ref?: string; // undefined means the default branch
	path?: string;
	segments?: string[]; // ref and path not split yet, as when added while rate limited
	minPath?: number; // segments that must be left over for the path, 1 for files
};

export type Link = {
	id: string;
	url: string;
	target: Target;
	seenSha?: string;
};

export type SnapshotStatus = "ok" | "notFound" | "unauthorized" | "noHistory" | "offline";

export type Commit = {
	sha: string;
	message: string;
	committedAt: string; // ISO 8601
	htmlUrl: string;
	etag?: string;
};

export type Snapshot = Partial<Commit> & {
	checkedAt: number; // epoch ms of the last server response, 0 if there was none
	status: SnapshotStatus;
};

export type Quota = { limit: number; remaining: number; resetAt: number }; // resetAt is in epoch ms

export type TokenMode = "memory" | "session" | "local";

export type SortOrder = "added" | "commit" | "name";

export type Preferences = { tokenMode: TokenMode; sortOrder: SortOrder; lastViewedAt?: number };

export type FetchResult =
	| { kind: "ok"; commit: Commit }
	| { kind: "notModified" | "noHistory" | "notFound" | "unauthorized" | "rateLimited" | "offline" };

// smarter return types for `querySelector`
// dom.d.ts
type StripModifiers<S extends string> = S extends `${infer Tag}.${string}`
	? StripModifiers<Tag>
	: S extends `${infer Tag}#${string}`
		? StripModifiers<Tag>
		: S extends `${infer Tag}[${string}`
			? StripModifiers<Tag>
			: S extends `${infer Tag}:${string}`
				? StripModifiers<Tag>
				: S;

type ExtractLastSegment<S extends string> = S extends `${string}>${infer Rest}`
	? ExtractLastSegment<Rest>
	: S extends `${string}+${infer Rest}`
		? ExtractLastSegment<Rest>
		: S extends `${string}~${infer Rest}`
			? ExtractLastSegment<Rest>
			: S extends `${string} ${infer Rest}`
				? ExtractLastSegment<Rest>
				: StripModifiers<S>;

type ParseSelector<S extends string> =
	ExtractLastSegment<S> extends keyof HTMLElementTagNameMap
		? HTMLElementTagNameMap[ExtractLastSegment<S>]
		: ExtractLastSegment<S> extends keyof SVGElementTagNameMap
			? SVGElementTagNameMap[ExtractLastSegment<S>]
			: HTMLElement;

export type QuerySelector = <S extends string>(selector: S, parent?: ParentNode) => ParseSelector<S>;

declare global {
	interface Element {
		closest<S extends string>(selector: S): ParseSelector<S>;
	}

	interface ParentNode {
		querySelectorAll<S extends string>(selector: S): NodeListOf<ParseSelector<S>>;
	}
}
