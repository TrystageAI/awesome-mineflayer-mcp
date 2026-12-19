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
  if (type === "death") {
    const why = d.message ?? d.cause ?? d.reason ?? d.deathMessage;
    return `DIED ${why ? String(why) : JSON.stringify(d)}`;
  }
  return `${type} ${JSON.stringify(d)}`.slice(0, 200);
}

/** Damage-attribution state (single bot per server process). */
let prevHealth: number | null = null;
let prevY: number | null = null;
let falling = false;
/** Last observed death reason, kept so the next pulse can repeat it once. */
let lastDeathReason: string | null = null;

/** Held-tool durability tracking: low-durability warning + break notice. */
let prevHeld: { name: string; left: number } | null = null;
/** Reliable tool-break notices from inventory slot updates (sampling can miss them). */
let brokeQueue: string[] = [];
let invHooked = false;

/** Hook inventory slot updates: announce a durable item that breaks (slot empties at max used). */
function hookInventoryBreaks(
  bot: NonNullable<ReturnType<ToolContext["manager"]["botOrNull"]>>,
): void {
  if (invHooked) return;
  invHooked = true;
  const inv = bot.inventory as unknown as {
    on?: (event: string, cb: (slot: number, oldItem: DurabilityItem | null, newItem: DurabilityItem | null) => void) => void;
  } | null;
  inv?.on?.("update_slot", (_slot, oldItem, newItem) => {
    try {
      const max = oldItem?.maxDurability;
      const used =
        typeof oldItem?.durabilityUsed === "number" ? oldItem.durabilityUsed : oldItem?.damage ?? 0;
      if (
        typeof max === "number" &&
        max > 0 &&
        typeof used === "number" &&
        used >= max &&
        (!newItem || !newItem.name)
      ) {
        brokeQueue.push(oldItem?.name ?? "tool");
      }
    } catch {
      // never let the break hook throw into the inventory event
    }
  });
}

interface DurabilityItem {
  name?: string;
  maxDurability?: number;
  durabilityUsed?: number;
  damage?: number;
}

/** Read remaining durability of the held item; null when not a durable item. */
function heldDurability(bot: NonNullable<ReturnType<ToolContext["manager"]["botOrNull"]>>): {
  name: string;
  left: number;
  max: number;
} | null {
  const h = bot.heldItem as unknown as DurabilityItem | null;
  if (!h?.name) return null;
  const max = h.maxDurability;
  if (typeof max !== "number" || max <= 0) return null;
  const used = typeof h.durabilityUsed === "number" ? h.durabilityUsed : h.damage ?? 0;
  const left = Math.max(0, max - used);
  return { name: h.name, left, max };
}

const HOSTILE_HINTS = [
  "zombie",
  "skeleton",
  "phantom",
  "creeper",
  "spider",
  "cave",
  "drowned",
  "witch",
  "slime",
  "enderman",
  "blaze",
  "ghast",
  "pillager",
  "vindicator",
  "ravager",
  "trystage",
];

/** Heuristic: why did health drop this tick? Order: suffocation > fall > mob > unknown. */
function attributeDamage(bot: NonNullable<ReturnType<ToolContext["manager"]["botOrNull"]>>, cause: string | null): string {
  try {
    const feet = bot.blockAt(bot.entity.position);
    if (feet && (feet as unknown as { boundingBox?: unknown }).boundingBox !== null) return "suffocation(feet-in-solid)";
  } catch {
    // blockAt can throw on unloaded chunks; ignore.
  }
  if (falling) return "fall";
  try {
    const p = bot.entity.position;
    const m = bot.nearestEntity(
      (e: { type?: string; position?: { distanceTo(v: unknown): number } }) =>
        e.type === "mob" && !!e.position && e.position.distanceTo(p) < 5,
    );
    if (m) {
      const n = String((m as unknown as { name?: string; mobType?: string }).name ?? "mob");
      return HOSTILE_HINTS.some((h) => n.toLowerCase().includes(h)) ? `mob-attack:${n}` : `mob-near:${n}`;
    }
  } catch {
    // entity scan is best-effort
  }
  void cause;
  return "unknown";
}

/** Build the pulse line, or null when no bot is connected / pulse disabled. */
export function pulseText(ctx: ToolContext): string | null {
  if (process.env.MCP_TOOL_PULSE === "0") return null;
  const bot = ctx.manager.botOrNull();
  if (!bot || !bot.entity) return null;
  hookInventoryBreaks(bot);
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

  // Held-tool durability: warn when low, announce when it breaks.
  try {
    while (brokeQueue.length) parts.push(`[warn] ${brokeQueue.shift()} broke (durability 0)`);
    const dur = heldDurability(bot);
    if (dur) {
      if (dur.left <= Math.max(1, Math.ceil(dur.max * 0.15))) {
        parts[0] += ` ⚠dur ${dur.name} ${dur.left}/${dur.max}`;
      }
      prevHeld = { name: dur.name, left: dur.left };
    } else if (prevHeld && prevHeld.left <= 2) {
      parts.push(`[warn] ${prevHeld.name} broke (durability 0)`);
      prevHeld = null;
    } else {
      prevHeld = null;
    }
  } catch {
    // durability reading must never break the pulse
  }

  // Vitals warnings so a dying bot is never one missed pulse away from death.
  try {
    const hp = Number(bot.health ?? 0);
    if (hp <= 6 && hp > 0) parts.push(`[warn] hp-low ${hp.toFixed(1)}`);
    if (Number(bot.food ?? 20) <= 6) parts.push(`[warn] food-low ${bot.food}`);
  } catch {
    // vitals warnings must never break the pulse
  }

  // Damage / fall attribution: compare against the previous pulse snapshot.
  try {
    const health = Number(bot.health ?? 0);
    const vy = (bot.entity as unknown as { velocity?: { y?: number } }).velocity?.y ?? 0;
    if (vy < -0.6) {
      falling = true;
    } else if (falling && vy >= -0.1) {
      falling = false;
    }
    if (prevHealth !== null) {
      const delta = health - prevHealth;
      if (delta < -0.05) {
        const dyDrop = prevY !== null ? prevY - p.y : 0;
        const cause = dyDrop >= 3 ? "fall" : attributeDamage(bot, null);
        parts[0] += ` dmg ${delta.toFixed(1)} (${cause})`;
      }
    }
    prevHealth = health;
    prevY = p.y;
  } catch {
    // attribution must never break the pulse
  }

  try {
    const drained = ctx.events.drain({ since: pulseCursor, types: [...PULSE_EVENT_TYPES] });
    pulseCursor = ctx.events.lastSeq;
    if (drained.events.length > 0) {
      const shown = drained.events.slice(-6).map((e) => summarize(e.type, e.data));
      parts.push(`[new] ${shown.join(" | ")}`);
      // Capture death reasons so the cause survives into the next pulse line.
      const DEATH_RE = /slain by|suffocated|fell|shot|blown up|burned|fireball|wither|drowned|magic|experienced|hit the ground|was killed|starved|despawned/i;
      for (const e of drained.events) {
        if (e.type === "death") {
          const d = (e.data ?? {}) as Record<string, unknown>;
          const why = d.message ?? d.cause ?? d.reason;
          if (why) lastDeathReason = String(why);
        } else if (e.type === "chat") {
          const msg = String((e.data as Record<string, unknown>)?.message ?? (e.data as Record<string, unknown>)?.text ?? "");
          if (DEATH_RE.test(msg)) lastDeathReason = msg.slice(0, 120);
        }
      }
    }
    if (lastDeathReason) {
      parts.push(`death=${lastDeathReason}`);
      lastDeathReason = null;
    }
  } catch {
    // Event reading must never break a tool result.
  }
  return parts.join(" ");
}