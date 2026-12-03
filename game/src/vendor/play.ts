// Copied from the play repo (sdk/play.ts). Update it there and re-run bun run sdk:copy.
// prestidge.dev play SDK: runs, achievements and leaderboards shared across every game on prestidge.dev.
// Calls never throw, and writes are fire-and-forget, so a game works the same when the API is down.

export type Outcome = "win" | "loss" | "quit" | "done";

export interface PlayOptions {
  /** The game's slug, as listed in the play API's worker/games.ts. */
  game: string;
  /** The game's build, so stats can be split by release. */
  version?: string | undefined;
  /**
   * The API's base URL. Defaults to https://api.prestidge.dev on prestidge.dev and its subdomains.
   * Elsewhere (local dev) the SDK does nothing unless this is set, e.g. to http://localhost:8787.
   */
  endpoint?: string | undefined;
}

export interface StartOptions {
  /** Splits stats and bests, e.g. "daily" or "endless". */
  mode?: string | undefined;
  /** Puts the run on one leaderboard within its mode, such as a daily challenge's date. */
  board?: string | undefined;
  meta?: Record<string, unknown> | undefined;
  /** Records the run as quit if the page closes before it finishes. Turn off for runs that survive a reload. */
  quitOnExit?: boolean | undefined;
}

export interface FinishResult {
  outcome: Outcome;
  score?: number | undefined;
  /** How far the run got, such as rounds cleared. Leaderboards rank it before score. */
  progress?: number | undefined;
  /** Active play time. Leave it out to use the time between start and finish. */
  durationMs?: number | undefined;
  meta?: Record<string, unknown> | undefined;
}

export interface Run {
  /** Store this with the game's save to finish the run after a reload with resume(id). */
  readonly id: string;
  finish(result: FinishResult): void;
}

export interface GameStats {
  game: string;
  mode: string;
  runs: number;
  finishes: number;
  wins: number;
  best: number | null;
  lastPlayedAt: number | null;
}

export interface Me {
  signedIn: boolean;
  user: { name: string; email: string | null; avatarUrl: string } | null;
  /** The name this player shows on leaderboards, if they have chosen one. */
  name: string | null;
  games: GameStats[];
}

export interface Achievement {
  key: string;
  title: string;
  description: string;
}

export interface AchievementState extends Achievement {
  unlockedAt: number | null;
  /** The share of this game's players who have it. */
  percent: number;
}

export interface BoardRow {
  rank: number;
  name: string;
  score: number;
  progress: number;
  meta: Record<string, unknown>;
  /** The row belongs to this player. */
  me: boolean;
}

export interface Board {
  rows: BoardRow[];
  /** This player's row, even when it's outside `rows`. */
  me: BoardRow | null;
}

export interface BoardQuery {
  mode?: string | undefined;
  board?: string | undefined;
  limit?: number | undefined;
}

export interface Play {
  start(options?: StartOptions): Run;
  /** A handle to finish a run started on an earlier page load. */
  resume(id: string): Run;
  /**
   * Unlocks an achievement listed for this game in the play API. Resolves to the achievement the first time it's
   * unlocked for this player, for the game to announce, and to null after that.
   */
  unlock(key: string, options?: { runId?: string | undefined }): Promise<Achievement | null>;
  /** This game's achievements with this player's unlocks, or null when the API can't be reached. */
  achievements(): Promise<AchievementState[] | null>;
  /** Sets the name this player shows on leaderboards. Players without one aren't listed. */
  setName(name: string): Promise<boolean>;
  /** Each named player's best score on a board, or null when the API can't be reached. */
  leaderboard(query?: BoardQuery): Promise<Board | null>;
  /** Resolves once writes sent so far have reached the API (or failed), e.g. before reading a leaderboard. */
  settled(): Promise<void>;
  /** This player's stats across games, or null when the API can't be reached. */
  me(game?: string): Promise<Me | null>;
  /** The prestidge.dev sign-in page, which comes back to `returnTo` (this page by default) afterwards. */
  signInUrl(returnTo?: string): string;
  signOut(): Promise<void>;
}

interface Queued {
  path: string;
  body: Record<string, unknown>;
}

const PROD = "https://api.prestidge.dev";
const LOGIN = "https://prestidge.dev/login";
const MAX_QUEUE = 100;

function defaultEndpoint(): string | null {
  const host = typeof location === "undefined" ? "" : location.hostname;
  return host === "prestidge.dev" || host.endsWith(".prestidge.dev") ? PROD : null;
}

function storage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export function createPlay(options: PlayOptions): Play {
  const endpoint = (options.endpoint ?? defaultEndpoint())?.replace(/\/$/, "") ?? null;
  const queueKey = `play.queue.${options.game}`;
  const achievementsKey = `play.achievements.${options.game}`;
  const open = new Map<string, number>();
  let flushing = false;
  // Writes go one at a time. A browser's first write creates its player and sets the cookie; writes sent alongside it
  // would each create a player of their own.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  };
  let synced: Promise<{ defs: Achievement[]; unlocked: string[] }> | null = null;

  const readQueue = (): Queued[] => {
    try {
      return JSON.parse(storage()?.getItem(queueKey) ?? "[]") as Queued[];
    } catch {
      return [];
    }
  };
  const writeQueue = (items: Queued[]): void => {
    try {
      if (items.length) storage()?.setItem(queueKey, JSON.stringify(items.slice(-MAX_QUEUE)));
      else storage()?.removeItem(queueKey);
    } catch {
      // Storage is full or blocked; queued events are best effort.
    }
  };

  // Text bodies keep these simple CORS requests, so no preflight is needed and sendBeacon can carry them.
  async function post(item: Queued): Promise<"ok" | "retry" | "drop"> {
    try {
      const res = await fetch(endpoint + item.path, {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "content-type": "text/plain" },
        body: JSON.stringify(item.body),
      });
      if (res.ok) return "ok";
      if (res.status >= 500 || res.status === 429) return "retry";
      console.warn(`[play] ${item.path} rejected:`, await res.text().catch(() => res.status));
      return "drop";
    } catch {
      return "retry";
    }
  }

  async function flush(): Promise<void> {
    if (flushing || !endpoint) return;
    flushing = true;
    try {
      let next = readQueue()[0];
      while (next) {
        if ((await post(next)) === "retry") break;
        // Re-read, because another send or tab may have changed the queue while this one was in flight.
        const sent = JSON.stringify(next);
        const rest = readQueue().filter((item) => JSON.stringify(item) !== sent);
        writeQueue(rest);
        next = rest[0];
      }
    } finally {
      flushing = false;
    }
  }

  function send(path: string, body: Record<string, unknown>): void {
    if (!endpoint) return;
    const item: Queued = { path, body: { ...body, game: options.game, at: Date.now() } };
    // A hidden page may be closing, so its writes can't wait behind others. Its player cookie is set by then.
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    void (hidden ? post(item) : serial(() => post(item))).then((result) => {
      if (result === "retry") writeQueue([...readQueue(), item]);
      else if (result === "ok" && readQueue().length) void serial(flush);
    });
  }

  async function get<T>(path: string): Promise<T | null> {
    if (!endpoint) return null;
    try {
      const res = await fetch(endpoint + path, {
        credentials: "include",
        signal: AbortSignal.timeout(4000),
      });
      return res.ok ? ((await res.json()) as T) : null;
    } catch {
      return null;
    }
  }

  async function fetchAchievements(): Promise<AchievementState[] | null> {
    const body = await get<{ games: { achievements: AchievementState[] }[] }>(
      `/v1/achievements?game=${encodeURIComponent(options.game)}`,
    );
    return body?.games[0]?.achievements ?? (body ? [] : null);
  }

  // The server's unlocks are the truth for this player. Unlocks still waiting in the queue count too.
  function syncAchievements(): Promise<{ defs: Achievement[]; unlocked: string[] }> {
    synced ??= fetchAchievements().then((list) => {
      let cached: { defs: Achievement[]; unlocked: string[] } = { defs: [], unlocked: [] };
      try {
        cached = { ...cached, ...JSON.parse(storage()?.getItem(achievementsKey) ?? "{}") };
      } catch {
        // A damaged cache is replaced below.
      }
      if (list) {
        const queued = readQueue()
          .filter((q) => q.path === "/v1/unlocks")
          .map((q) => q.body.achievement as string);
        cached = {
          defs: list.map(({ key, title, description }) => ({ key, title, description })),
          unlocked: [
            ...new Set([...list.filter((a) => a.unlockedAt).map((a) => a.key), ...queued]),
          ],
        };
      }
      return cached;
    });
    return synced;
  }

  function saveAchievements(state: { defs: Achievement[]; unlocked: string[] }): void {
    try {
      storage()?.setItem(achievementsKey, JSON.stringify(state));
    } catch {
      // Without storage, an unlock may be announced again on a later visit.
    }
  }

  if (endpoint && typeof window !== "undefined") {
    void serial(flush);
    window.addEventListener("online", () => void serial(flush));
    // Open runs stay open after this, because a page restored from the back/forward cache carries on playing them.
    window.addEventListener("pagehide", () => {
      for (const [id, startedAt] of open) {
        const body = {
          id,
          game: options.game,
          outcome: "quit",
          durationMs: Date.now() - startedAt,
          at: Date.now(),
        };
        const blob = new Blob([JSON.stringify(body)], { type: "text/plain" });
        if (!navigator.sendBeacon?.(`${endpoint}/v1/runs/finish`, blob)) {
          writeQueue([...readQueue(), { path: "/v1/runs/finish", body }]);
        }
      }
    });
  }

  function handle(id: string): Run {
    let finished = false;
    return {
      id,
      finish(result: FinishResult): void {
        if (finished) return;
        finished = true;
        open.delete(id);
        const score = typeof result.score === "number" ? Math.round(result.score) : undefined;
        send("/v1/runs/finish", { id, ...result, score });
      },
    };
  }

  return {
    start(startOptions: StartOptions = {}): Run {
      const id = crypto.randomUUID();
      if (startOptions.quitOnExit !== false) open.set(id, Date.now());
      send("/v1/runs/start", {
        id,
        mode: startOptions.mode,
        board: startOptions.board,
        version: options.version,
        meta: startOptions.meta,
      });
      return handle(id);
    },

    resume: handle,

    async unlock(
      key: string,
      unlockOptions: { runId?: string | undefined } = {},
    ): Promise<Achievement | null> {
      const state = await syncAchievements();
      if (state.unlocked.includes(key)) return null;
      state.unlocked.push(key);
      saveAchievements(state);
      send("/v1/unlocks", { achievement: key, runId: unlockOptions.runId });
      return state.defs.find((d) => d.key === key) ?? { key, title: key, description: "" };
    },

    achievements: fetchAchievements,

    async setName(name: string): Promise<boolean> {
      if (!endpoint) return false;
      return (await serial(() => post({ path: "/v1/name", body: { name } }))) === "ok";
    },

    leaderboard(query: BoardQuery = {}): Promise<Board | null> {
      const params = new URLSearchParams({
        game: options.game,
        mode: query.mode ?? "",
        board: query.board ?? "",
      });
      if (query.limit) params.set("limit", String(query.limit));
      return get<Board>(`/v1/leaderboard?${params}`);
    },

    async settled(): Promise<void> {
      await chain;
    },

    me(game?: string): Promise<Me | null> {
      return get<Me>(`/v1/me${game ? `?game=${encodeURIComponent(game)}` : ""}`);
    },

    signInUrl(returnTo?: string): string {
      const back = returnTo ?? (typeof location === "undefined" ? "" : location.href);
      return back ? `${LOGIN}?return=${encodeURIComponent(back)}` : LOGIN;
    },

    async signOut(): Promise<void> {
      if (!endpoint) return;
      try {
        await fetch(`${endpoint}/api/auth/sign-out`, { method: "POST", credentials: "include" });
      } catch {
        // Signing out offline leaves the session in place until the next try.
      }
    },
  };
}
