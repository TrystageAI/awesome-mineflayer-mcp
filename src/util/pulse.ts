/**
 * Vitals pulse: a compact status block appended to EVERY tool result so the
 * agent always knows its own hp/food/position/in-game clock and never misses a
 * chat line or a death, without having to spend an extra observation call.
 *
 * Design notes:
 *  - The state-inspection group (get_state / get_observation / …) already
 *    returns vitals, so the registry skips the pulse for it.
 *  - The pulse cursor tracks the newest event seq already summarised; each
 *    pulse reports chat/death/goal_reached/kicked/respawn events since then.
 *    The buffer is never mutated by reading, so advancing the cursor here is
 *    safe even while get_events paginates independently.
 *  - Set MCP_TOOL_PULSE=0 to disable entirely.
 */

import type { ToolContext } from "../context.js";

const PULSE_EVENT_TYPES = ["chat", "death", "goal_reached", "kicked", "respawn", "spawn"] as const;

/** Newest event seq already folded into a pulse. Single bot per server process. */
let pulseCursor = 0;

/** In-game clock HH:MM from a 0..24000 timeOfDay tick value. */
function clock(timeOfDay: number): string {
  const hours = Math.floor((timeOfDay / 1000 + 6) % 24);
  const minutes = Math.floor(((timeOfDay % 1000) / 1000) * 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/** Best-effort plain-text rendering of an event payload (chat messages etc.). */
function summarize(type: string, data: unknown): string {
  const d = (data ?? {}) as Record<string, unknown>;
  if (type === "chat") {
    const msg = d.message ?? d.text ?? d;
    const who = d.username ?? d.sender ?? null;
    return who ? `${who}: ${String(msg)}` : String(msg);
  }
  if (type === "death") return `DIED ${JSON.stringify(d)}`;
  return `${type} ${JSON.stringify(d)}`.slice(0, 200);
}

/** Build the pulse line, or null when no bot is connected / pulse disabled. */
export function pulseText(ctx: ToolContext): string | null {
  if (process.env.MCP_TOOL_PULSE === "0") return null;
  const bot = ctx.manager.botOrNull();
  if (!bot || !bot.entity) return null;
  const p = bot.entity.position;
  const time = bot.time as unknown as
    | { timeOfDay?: number; day?: number; isDay?: boolean }
    | undefined;
  const timeOfDay = time?.timeOfDay ?? 0;
  const maxHealth = typeof bot.health === "number" ? Math.max(20, Math.ceil(bot.health)) : 20;
  const parts = [
    `[pulse] hp ${Number(bot.health ?? 0).toFixed(1)}/${maxHealth} food ${bot.food ?? 0} (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)})`,
  ];
  if (time?.day !== undefined) {
    parts[0] += ` day ${time.day} ${clock(timeOfDay)}${time.isDay ? "" : " NIGHT"}`;
  }
  const held = (bot.heldItem as unknown as { name?: string } | null)?.name;
  parts[0] += held ? ` held ${held}` : "";

  try {
    const drained = ctx.events.drain({ since: pulseCursor, types: [...PULSE_EVENT_TYPES] });
    pulseCursor = ctx.events.lastSeq;
    if (drained.events.length > 0) {
      const shown = drained.events.slice(-6).map((e) => summarize(e.type, e.data));
      parts.push(`[new] ${shown.join(" | ")}`);
    }
  } catch {
    // Event reading must never break a tool result.
  }
  return parts.join(" ");
}