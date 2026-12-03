/**
 * Reports runs and achievements to the shared prestidge.dev play API, so they show on a player's prestidge.dev
 * stats and follow a signed-in player between devices. Everything here respects the playtest data setting.
 */

import { achievementDefinitions, type AchievementId } from "../achievements/achievementStore";
import type { GameAction, GameState } from "../game/gameReducer";
import { loadTelemetryPreference } from "../settings/settingsStore";
import { createPlay, type Run } from "../vendor/play";

const play = createPlay({
  game: "lgtm",
  endpoint: import.meta.env.VITE_PLAY_ENDPOINT as string | undefined,
});

let current: Run | undefined;
let lastRunId: string | undefined;

export function reportRunAction(action: GameAction, before: GameState, after: GameState): void {
  if (!loadTelemetryPreference()) return;
  if (action.type === "START_RUN") {
    current?.finish({ outcome: "quit" });
    current = play.start();
    lastRunId = current.id;
  }
  if (current && before.screen.name !== "retro" && after.screen.name === "retro" && after.run) {
    const screen = after.screen;
    const run = after.run;
    current.finish({
      outcome: screen.outcome === "victory" ? "win" : "loss",
      meta: {
        squad: run.squad,
        boss: run.selectedBossId,
        ...(screen.outcome === "defeat" ? { cause: screen.cause } : {}),
        morale: run.morale,
        techDebt: run.techDebt,
        peakTechDebt: run.peakTechDebt,
        tools: run.tools.length,
      },
    });
    current = undefined;
  }
}

export function reportAchievements(ids: readonly AchievementId[]): void {
  if (!loadTelemetryPreference()) return;
  for (const id of ids) void play.unlock(id, { runId: lastRunId });
}

/**
 * Sends achievements earned in this browser that the API hasn't seen, and returns this browser's achievements plus
 * any the player earned elsewhere, in the game's order.
 */
export async function syncAchievements(
  local: readonly AchievementId[],
): Promise<readonly AchievementId[]> {
  if (!loadTelemetryPreference()) return local;
  const remote = await play.achievements();
  if (!remote) return local;
  reportAchievements(local);
  const unlocked = new Set<string>([
    ...local,
    ...remote.filter((a) => a.unlockedAt !== null).map((a) => a.key),
  ]);
  return achievementDefinitions.map((a) => a.id).filter((id) => unlocked.has(id));
}

export interface PlayAccount {
  /** The signed-in player's name, or null for an anonymous player. */
  name: string | null;
  href: string;
}

/** Where the title screen's account button goes. Null when syncing is off or the API can't be reached. */
export async function loadAccount(): Promise<PlayAccount | null> {
  if (!loadTelemetryPreference()) return null;
  const me = await play.me();
  if (!me) return null;
  if (!me.user) return { name: null, href: play.signInUrl() };
  return { name: me.user.name || me.user.email || "Your stats", href: "https://prestidge.dev/me" };
}
