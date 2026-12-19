/**
 * Passive survival behaviors (always-on, no tool call required):
 *
 *  - Kill aura: whenever a hostile mob comes within `radius` blocks while the
 *    bot is idle (no pathfinder goal / no exclusive action lock held), swing at
 *    it via the pvp plugin. Respects the pvp plugin config (followRange,
 *    attackRange, meleeMode).
 *  - Water walk: while the bot's feet are inside a liquid block, keep it
 *    floating at the surface (upward velocity + jump) instead of sinking.
 *
 * Both are opt-out via env: MCP_KILL_AURA=0 / MCP_WATER_WALK=0.
 * Configurable via MCP_KILL_AURA_RADIUS (default 12).
 *
 * The module returns a detach function so BotManager can undo everything on
 * disconnect/teardown.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

const TICK_MS = 50;

export interface BehaviorConfig {
  killAura: boolean;
  waterWalk: boolean;
  killAuraRadius: number;
  respawnGuard: boolean;
  moveWatchdog: boolean;
}

export function behaviorConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BehaviorConfig {
  const num = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    killAura: env.MCP_KILL_AURA !== "0" && env.MCP_KILL_AURA !== "false",
    waterWalk: env.MCP_WATER_WALK !== "0" && env.MCP_WATER_WALK !== "false",
    killAuraRadius: num(env.MCP_KILL_AURA_RADIUS, 12),
    respawnGuard: env.MCP_RESPAWN_GUARD !== "0" && env.MCP_RESPAWN_GUARD !== "false",
    moveWatchdog: env.MCP_MOVE_WATCHDOG !== "0" && env.MCP_MOVE_WATCHDOG !== "false",
  };
}

/** Hostile mobs the kill aura should target. Passive animals are never touched. */
const HOSTILE_TYPES = new Set([
  "zombie",
  "husk",
  "drowned",
  "zombie_villager",
  "skeleton",
  "stray",
  "creeper",
  "spider",
  "cave_spider",
  "enderman",
  "silverfish",
  "slime",
  "magma_cube",
  "phantom",
  "pillager",
  "vindicator",
  "evoker",
  "vex",
  "witch",
  "warden",
  "blaze",
  "ghast",
  "piglin_brute",
  "hoglin",
  "zoglin",
]);

export function startBehaviors(bot: Bot, config: BehaviorConfig = behaviorConfigFromEnv()): () => void {
  const detachFns: Array<() => void> = [];

  if (config.killAura) detachFns.push(startKillAura(bot, config.killAuraRadius));
  if (config.waterWalk) detachFns.push(startWaterWalk(bot));
  if (config.respawnGuard) detachFns.push(startRespawnGuard(bot));
  if (config.moveWatchdog) detachFns.push(startMoveWatchdog(bot));

  return () => {
    for (const fn of detachFns) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  };
}

// --- kill aura ---

function startKillAura(bot: Bot, radius: number): () => void {
  let busy = false;

  const onTick = (): void => {
    if (busy) return;
    const entity = bot.entity;
    if (!entity) return;
    // Fight even while working (pathfinder goal / dig lock): shaft bottoms open
    // into mineshafts — the idle-only gate let swarms grind the bot down
    // mid-drill (deaths at y-2 while drilling). Manual driving still wins.
    const any = bot as any;
    if (anyMoveControl(bot)) return;

    let target: any = null;
    let best = Infinity;
    for (const e of Object.values(bot.entities)) {
      if (!e || e === entity || !e.position) continue;
      if (!HOSTILE_TYPES.has(e.name ?? e.kind ?? "")) continue;
      if (e.velocity == null) continue;
      const d = entity.position.distanceTo(e.position);
      if (d <= radius && d < best) {
        best = d;
        target = e;
      }
    }
    if (!target || target.id == null) return;
    // Melee reach gate: swings beyond ~3 blocks are silent no-ops server-side.
    // Without this the aura burned its 250ms busy window on out-of-reach
    // zombies (swarm hovered at 3-4.5 blocks in the shaft) and never killed.
    if (best > 2.8) return;

    busy = true;
    // Face + swing once per tick until the pvp loop or the aura takes over.
    try {
      // No lookAt here: swinging must not yank the heading mid-walk (the old
      // comment above the gate documented that desync). Attack is server-side.
      any.attack?.(target, undefined, false);
    } catch {
      /* ignore transient combat errors */
    }
    // Let the pvp plugin's own loop run a bit if it is engaged; release the
    // gate on the next ticks.
    setTimeout(() => {
      busy = false;
    }, 250);
  };

  const iv = setInterval(onTick, TICK_MS);
  return () => clearInterval(iv);
}

// --- water walk ---

function startWaterWalk(bot: Bot): () => void {
  const onTick = (): void => {
    const entity = bot.entity;
    if (!entity || !entity.position) return;
    const block = bot.blockAt(entity.position.floor());
    const name = block?.name ?? "";
    if (name !== "water" && name !== "flowing_water") return;

    // Floating: cancel sinking, nudge up, and jump to break the surface.
    if (entity.velocity.y < 0.05) {
      entity.velocity.y = 0.08;
    }
    try {
      (bot as any).setControlState?.("jump", true);
      setTimeout(() => {
        try {
          (bot as any).setControlState?.("jump", false);
        } catch {
          /* ignore */
        }
      }, 100);
    } catch {
      /* ignore */
    }
  };

  const iv = setInterval(onTick, TICK_MS);
  return () => clearInterval(iv);
}

// --- manual-control helper ---

/** True while the operator is driving: aura must not steal yaw mid-walk. */
function anyMoveControl(bot: Bot): boolean {
  const cs = (bot as any).controlState;
  if (!cs) return false;
  return Boolean(cs.forward || cs.back || cs.left || cs.right || cs.sprint);
}

// --- respawn guard ---

/** Blocks the bot can safely occupy its feet cell in (never "embedded"). */
const NON_BLOCKING = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "lava",
  "fire",
  "sapling",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "snow",
  "vine",
  "twisting_vines",
  "weeping_vines",
  "cave_vines",
]);

/**
 * On respawn the server may place the bot inside a solid block and stale
 * control states (e.g. a held `forward`) make it lurch toward block corners
 * while the server rubber-bands it back. Guard: drop all controls, stop the
 * pathfinder, and if we respawn embedded, dig the occupying block out.
 */
function startRespawnGuard(bot: Bot): () => void {
  const onRespawn = (): void => {
    try {
      bot.clearControlStates();
    } catch {
      /* ignore */
    }
    try {
      (bot as any).pathfinder?.stop?.();
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        const e = bot.entity;
        if (!e || !e.position) return;
        const b = bot.blockAt(e.position.floor());
        if (!b || !b.name) return;
        if (NON_BLOCKING.has(b.name)) return;
        bot.dig(b).catch(() => {
          /* ignore: best-effort self-rescue */
        });
      } catch {
        /* ignore */
      }
    }, 250);
  };
  bot.on("respawn", onRespawn);
  return () => {
    try {
      bot.removeListener("respawn", onRespawn);
    } catch {
      /* ignore */
    }
  };
}

// --- movement watchdog ---

/**
 * Client/server position-desync watchdog. Freeze signature observed live:
 * movement control held + entity.onGround false + non-zero velocity +
 * position pinned while the server spams forcedMove corrections. Detecting
 * ~1.5s of that pattern, toggle client physics to force a full position
 * resync (the only recovery that has proven reliable in-game).
 */
function startMoveWatchdog(bot: Bot): () => void {
  let lastPos: { x: number; y: number; z: number } | null = null;
  let lastT = 0;
  let stuckMs = 0;
  let cooldownUntil = 0;

  const onTick = (): void => {
    const e = bot.entity;
    if (!e || !e.position) {
      lastPos = null;
      return;
    }
    const now = Date.now();
    if (lastPos) {
      const dx = e.position.x - lastPos.x;
      const dy = e.position.y - lastPos.y;
      const dz = e.position.z - lastPos.z;
      const delta = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const dt = now - lastT;
      const vel = e.velocity;
      const velMag = vel ? Math.sqrt(vel.x * vel.x + vel.y * vel.y + vel.z * vel.z) : 0;
      // Signature A: operator-driven desync — control held, onGround false,
      // non-zero velocity, position pinned.
      const frozenDrive =
        anyMoveControl(bot) &&
        e.onGround === false &&
        delta < 0.02 &&
        velMag > 0.005;
      // Signature B: impossible stand — onGround true while the cell below the
      // feet is not a support block (client thinks grounded, world says air).
      // Velocity-agnostic: the stale-grounded state keeps residual velocity.
      let frozenStand = false;
      if (e.onGround === true) {
        const sb = bot.blockAt(
          new Vec3(
            Math.floor(e.position.x),
            Math.floor(e.position.y) - 1,
            Math.floor(e.position.z),
          ),
        );
        frozenStand = Boolean(sb && NON_BLOCKING.has(sb.name));
      }
      // Signature C: idle pin — no control held, not grounded, non-zero
      // velocity, position pinned (gravity applied but never integrated).
      const frozenIdle =
        !anyMoveControl(bot) &&
        e.onGround === false &&
        velMag > 0.005 &&
        delta < 0.02;
      stuckMs = frozenDrive || frozenStand || frozenIdle ? stuckMs + dt : 0;
    }
    lastPos = { x: e.position.x, y: e.position.y, z: e.position.z };
    lastT = now;

    if (stuckMs < 1500) return;
    stuckMs = 0;
    if (now < cooldownUntil) return;
    cooldownUntil = now + 15000;
    try {
      (bot as any).physicsEnabled = false;
      setTimeout(() => {
        try {
          (bot as any).physicsEnabled = true;
        } catch {
          /* ignore */
        }
      }, 150);
      console.warn(
        `[behaviors] move watchdog: position desync (control held, onGround false, pinned pos) at`,
        e.position.x,
        e.position.y,
        e.position.z,
        "- resynced physics",
      );
    } catch {
      /* ignore */
    }
  };

  const iv = setInterval(onTick, TICK_MS);
  return () => clearInterval(iv);
}