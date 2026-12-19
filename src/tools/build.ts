/**
 * Higher-level build/dig macros built on pathfinder + dig + the tool plugin.
 *
 * Each loops internally over many blocks, repositions the bot as needed, equips
 * the best tool, and is mutually-exclusive + cancellable via the action lock
 * (supersede with a new long action, or cancel_task). They report how many
 * blocks were dug/placed/skipped/failed so a partial result is still useful.
 */

import { z } from "zod";
import { Vec3 } from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
const { goals } = pathfinderPkg;
import type { Bot } from "mineflayer";
import type { Registrar } from "./registry.js";
import type { ToolContext } from "../context.js";
import { ToolError } from "../util/errors.js";
import { resolveItem } from "../util/resolve.js";
import { withTimeout } from "../util/async.js";
import { DEFAULT_ACTION_TIMEOUT_MS } from "../config.js";

const HARD_CAP = 20_000; // max cells we'll enumerate for a single macro
const coord = z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() });

type Dir = "north" | "south" | "east" | "west" | "forward";

function dirVector(dir: Dir, bot: Bot): { dx: number; dz: number } {
  if (dir === "north") return { dx: 0, dz: -1 };
  if (dir === "south") return { dx: 0, dz: 1 };
  if (dir === "east") return { dx: 1, dz: 0 };
  if (dir === "west") return { dx: -1, dz: 0 };
  // forward: nearest cardinal to the bot's facing
  const yaw = bot.entity?.yaw ?? 0;
  const fdx = -Math.sin(yaw);
  const fdz = Math.cos(yaw);
  return Math.abs(fdx) >= Math.abs(fdz)
    ? { dx: fdx >= 0 ? 1 : -1, dz: 0 }
    : { dx: 0, dz: fdz >= 0 ? 1 : -1 };
}

function isSolid(block: { name: string; boundingBox?: string } | null): boolean {
  return !!block && block.name !== "air" && block.boundingBox === "block";
}

/**
 * Clockwise perimeter cells of a Chebyshev ring of the given radius, starting at
 * (-r, -r) so consecutive cells (and the lap seam back to (-r,-r)) are adjacent —
 * the walkable spiral path drill_down uses. 8r cells, e.g. 16 for r=2.
 */
function ringCells(r: number): { dx: number; dz: number }[] {
  const out: { dx: number; dz: number }[] = [];
  for (let i = -r; i <= r; i++) out.push({ dx: i, dz: -r });
  for (let i = -r + 1; i <= r; i++) out.push({ dx: r, dz: i });
  for (let i = r - 1; i >= -r + 1; i--) out.push({ dx: i, dz: r });
  for (let i = r - 1; i >= -r + 1; i--) out.push({ dx: -r, dz: i });
  return out;
}

/** Auto-pick heuristic for pillar_up: block-ish names, excluding tools/weapons/gear. */
const PLACEABLE_NAME =
  /^(cobblestone|cobbled_deepslate|stone|dirt|grass_block|sand|gravel|netherrack|end_stone|blackstone|basalt|tuff|deepslate|andesite|diorite|granite|bricks|nether_bricks|mud|packed_mud)/;
const NOT_PLACEABLE_NAME = /(pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots|bucket|shield|bow|arrow|trapdoor)/;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Tool family + tier scan. We do NOT use mineflayer-tool /
 * pathfinder.bestHarvestTool here: on this server (1.21.11) their dig-time
 * lookup mis-ranks garbage (returns rotten_flesh/string for stone), so the
 * bot mined stone holding seeds/string. Tier scan is registry-independent.
 */
const TOOL_TIERS = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];
function toolFamilyFor(blockName: string): "pickaxe" | "axe" | "shovel" | "none" {
  if (/(stone|deepslate|_ore|granite|diorite|andesite|tuff|basalt|blackstone|obsidian|netherrack|end_stone|quartz|calcite|amethyst|coal|redstone|lapis|copper|iron|gold|emerald|diamond|ice)/.test(blockName))
    return "pickaxe";
  if (/(log|planks|wood|table|fence|sign|boat|chest|barrel|bookshelf|ladder|stick|sapling|leaves|wool|carpet|note_block|jukebox|door|trapdoor|scaffold|bamboo|pumpkin|melon)/.test(blockName))
    return "axe";
  if (/(dirt|grass|sand|gravel|clay|snow|soul_sand|farmland|dirt_path|mud)/.test(blockName)) return "shovel";
  return "none";
}
function bestToolFor(bot: Bot, blockName: string) {
  const fam = toolFamilyFor(blockName);
  if (fam === "none") return null;
  const items = bot.inventory.items().filter((i) => i.name.endsWith(`_${fam}`));
  for (const t of TOOL_TIERS) {
    const it = items.find((i) => i.name === `${t}_${fam}`);
    if (it) return it;
  }
  return null;
}
async function equipBestToolFor(bot: Bot, block: { name: string }): Promise<boolean> {
  const t = bestToolFor(bot, block.name);
  if (!t) return false;
  try {
    await bot.equip(t, "hand");
    return true;
  } catch {
    return false;
  }
}

/** Dig every solid block in `coords` (closest first), repositioning + tooling as needed. */
async function clearBlocks(
  ctx: ToolContext,
  bot: Bot,
  coords: Vec3[],
  maxBlocks: number,
): Promise<Record<string, unknown>> {
  const origin = bot.entity?.position ?? new Vec3(0, 0, 0);
  coords.sort((a, b) => a.distanceSquared(origin) - b.distanceSquared(origin));

  const bb = bot as unknown as {
    canDigBlock?: (b: unknown) => boolean;
    tool?: { equipForBlock?: (b: unknown, opts: unknown) => Promise<void> };
  };
  const h = ctx.locks.begin("build", () => {
    try {
      bot.pathfinder.stop();
      bot.stopDigging();
    } catch {
      /* ignore */
    }
  });
  let dug = 0;
  let skipped = 0;
  let failed = 0;
  try {
    for (const pos of coords) {
      if (h.signal.aborted) throw new ToolError("CANCELLED", "build action was cancelled");
      if (dug >= maxBlocks) break;
      let block = bot.blockAt(pos);
      if (!isSolid(block)) {
        skipped++;
        continue;
      }
      try {
        if (bb.canDigBlock && !bb.canDigBlock(block)) {
          await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 2));
          block = bot.blockAt(pos);
          if (!isSolid(block)) {
            skipped++;
            continue;
          }
        }
        if (bb.canDigBlock && !bb.canDigBlock(block)) {
          failed++;
          continue;
        }
        await equipBestToolFor(bot, block!);
        await withTimeout(bot.dig(block!), DEFAULT_ACTION_TIMEOUT_MS, "dig");
        dug++;
      } catch {
        if (h.signal.aborted) throw new ToolError("CANCELLED", "build action was cancelled");
        failed++;
      }
    }
    return { ok: true, dug, skipped, failed, targeted: coords.length, hitLimit: dug >= maxBlocks };
  } finally {
    h.release();
  }
}

function enumerateBox(from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): Vec3[] {
  const x0 = Math.min(from.x, to.x);
  const x1 = Math.max(from.x, to.x);
  const y0 = Math.min(from.y, to.y);
  const y1 = Math.max(from.y, to.y);
  const z0 = Math.min(from.z, to.z);
  const z1 = Math.max(from.z, to.z);
  const volume = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
  if (volume > HARD_CAP) {
    throw new ToolError(
      "INVALID_ARGS",
      `Region is too large (${volume} blocks > ${HARD_CAP} cap). Shrink it or split into passes.`,
    );
  }
  const out: Vec3[] = [];
  for (let x = x0; x <= x1; x++)
    for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) out.push(new Vec3(x, y, z));
  return out;
}

export function registerBuild(reg: Registrar): void {
  reg({
    name: "clear_region",
    group: "build",
    description:
      "Dig out every solid block in the axis-aligned box from `from` to `to` (inclusive). Closest blocks first; the bot repositions and auto-equips tools. Stops after `maxBlocks` digs (default 256). Cancellable; reports dug/skipped/failed.",
    inputSchema: {
      from: coord.describe("One corner of the box"),
      to: coord.describe("Opposite corner of the box"),
      maxBlocks: z.number().int().min(1).max(HARD_CAP).optional().describe("Max blocks to dig this call (default 256)"),
    },
    annotations: { title: "Clear region", destructiveHint: true },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      const coords = enumerateBox(args.from, args.to);
      return clearBlocks(ctx, bot, coords, args.maxBlocks ?? 256);
    },
  });

  reg({
    name: "dig_tunnel",
    group: "build",
    description:
      "Dig a straight tunnel from the bot in a horizontal direction. `length` blocks long, `width` wide (centered, default 1), `height` tall (default 2 so the bot fits). Cancellable; reports progress.",
    inputSchema: {
      direction: z.enum(["north", "south", "east", "west", "forward"]).describe("Horizontal direction to tunnel"),
      length: z.number().int().min(1).max(256).describe("How many blocks forward"),
      width: z.number().int().min(1).max(16).optional().describe("Tunnel width, centered (default 1)"),
      height: z.number().int().min(1).max(16).optional().describe("Tunnel height (default 2)"),
    },
    annotations: { title: "Dig tunnel", destructiveHint: true },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      const p = bot.entity!.position;
      const sx = Math.floor(p.x);
      const sy = Math.floor(p.y);
      const sz = Math.floor(p.z);
      const { dx, dz } = dirVector(args.direction, bot);
      const W = args.width ?? 1;
      const H = args.height ?? 2;
      // perpendicular horizontal axis for width
      const px = dz === 0 ? 0 : 1;
      const pz = dx === 0 ? 0 : 1;
      const wStart = -Math.floor((W - 1) / 2);
      const coords: Vec3[] = [];
      for (let d = 1; d <= args.length; d++) {
        for (let hgt = 0; hgt < H; hgt++) {
          for (let w = 0; w < W; w++) {
            const off = wStart + w;
            coords.push(new Vec3(sx + dx * d + px * off, sy + hgt, sz + dz * d + pz * off));
          }
        }
      }
      const res = await clearBlocks(ctx, bot, coords, coords.length);
      return { ...res, direction: args.direction, length: args.length, width: W, height: H };
    },
  });

  reg({
    name: "dig_staircase",
    group: "build",
    description:
      "Dig a descending staircase from the bot in a horizontal direction: each step moves one block forward and one block down, carving a `height`-tall (default 2) opening so the bot can walk down. `depth` is how many blocks to descend. Cancellable.",
    inputSchema: {
      direction: z.enum(["north", "south", "east", "west", "forward"]).describe("Horizontal direction to descend"),
      depth: z.number().int().min(1).max(128).describe("How many blocks down to dig"),
      height: z.number().int().min(2).max(4).optional().describe("Headroom per step (default 2)"),
    },
    annotations: { title: "Dig staircase", destructiveHint: true },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      const p = bot.entity!.position;
      const sx = Math.floor(p.x);
      const sy = Math.floor(p.y);
      const sz = Math.floor(p.z);
      const { dx, dz } = dirVector(args.direction, bot);
      const H = args.height ?? 2;
      const coords: Vec3[] = [];
      for (let s = 1; s <= args.depth; s++) {
        // Step s: one further along dir, one lower. Carve the column the bot walks into.
        const bx = sx + dx * s;
        const bz = sz + dz * s;
        const by = sy - s;
        for (let hgt = 0; hgt < H; hgt++) coords.push(new Vec3(bx, by + hgt, bz));
      }
      const res = await clearBlocks(ctx, bot, coords, coords.length);
      return { ...res, direction: args.direction, depth: args.depth, endsAtY: sy - args.depth };
    },
  });

  reg({
    name: "fill_region",
    group: "build",
    description:
      "Place `block` into every empty (air) cell of the axis-aligned box from `from` to `to`. Best-effort: the bot must have the material and be able to reach a supporting face — cells with no adjacent solid to build against are skipped. Stops after `maxBlocks` placements (default 256). Cancellable; reports placed/skipped/failed.",
    inputSchema: {
      from: coord.describe("One corner of the box"),
      to: coord.describe("Opposite corner of the box"),
      block: z.union([z.string(), z.number().int()]).describe('Block/item to place, e.g. "cobblestone"'),
      maxBlocks: z.number().int().min(1).max(HARD_CAP).optional().describe("Max blocks to place this call (default 256)"),
    },
    annotations: { title: "Fill region", destructiveHint: true },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      const resolved = resolveItem(bot.registry as any, args.block);
      const coords = enumerateBox(args.from, args.to);
      const origin = bot.entity?.position ?? new Vec3(0, 0, 0);
      coords.sort((a, b) => a.distanceSquared(origin) - b.distanceSquared(origin));

      const FACES: Array<[number, number, number]> = [
        [0, -1, 0], [0, 1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1],
      ];
      const h = ctx.locks.begin("build", () => {
        try {
          bot.pathfinder.stop();
        } catch {
          /* ignore */
        }
      });
      let placed = 0;
      let skipped = 0;
      let failed = 0;
      try {
        for (const pos of coords) {
          if (h.signal.aborted) throw new ToolError("CANCELLED", "fill_region was cancelled");
          if (placed >= (args.maxBlocks ?? 256)) break;
          const here = bot.blockAt(pos);
          if (here && here.name !== "air") {
            skipped++;
            continue;
          }
          // Need a solid neighbor to place against.
          let ref: { x: number; y: number; z: number } | null = null;
          let face: [number, number, number] | null = null;
          for (const f of FACES) {
            const np = new Vec3(pos.x + f[0], pos.y + f[1], pos.z + f[2]);
            if (isSolid(bot.blockAt(np))) {
              ref = np;
              face = [-f[0], -f[1], -f[2]];
              break;
            }
          }
          if (!ref || !face) {
            skipped++;
            continue;
          }
          try {
            const have = bot.inventory.items().find((i) => i.name === resolved.name);
            if (!have) throw new ToolError("MISSING_ITEM", `Out of ${resolved.name}.`);
            await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3));
            await bot.equip(resolved.id, "hand");
            const refBlock = bot.blockAt(new Vec3(ref.x, ref.y, ref.z));
            if (!refBlock) {
              failed++;
              continue;
            }
            await withTimeout(
              bot.placeBlock(refBlock, new Vec3(face[0], face[1], face[2])),
              DEFAULT_ACTION_TIMEOUT_MS,
              "place_block",
            );
            placed++;
          } catch (e) {
            if (h.signal.aborted) throw new ToolError("CANCELLED", "fill_region was cancelled");
            if (e instanceof ToolError && e.code === "MISSING_ITEM") throw e;
            failed++;
          }
        }
        return { ok: true, placed, skipped, failed, targeted: coords.length, block: resolved.name };
      } finally {
        h.release();
      }
    },
  });

  reg({
    name: "pillar_up",
    group: "build",
    description:
      "Pillar up (jump-place): for each step, digs away solid blocks directly above the bot's head, then jumps and places a block against the top face of the block it stands on at the jump apex, repeating `length` times. `block` is an item NAME (e.g. \"cobblestone\"); omitted = auto-pick the first block-ish stack in the inventory. Consumes one block per step and stops early if the stack runs out. Cancellable; reports placed/failed/ceilingDug.",
    inputSchema: {
      length: z.number().int().min(1).max(128).describe("How many blocks up to pillar"),
      block: z
        .string()
        .optional()
        .describe('Block/item name to pillar with, e.g. "cobblestone" (default: auto-pick from inventory)'),
    },
    annotations: { title: "Pillar up", destructiveHint: true },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      const p0 = bot.entity!.position;
      const sy0 = Math.floor(p0.y);

      // Resolve the pillar block: explicit name, else auto-pick a placeable stack.
      let resolved: { id: number; name: string };
      if (args.block) {
        resolved = resolveItem(bot.registry as never, args.block);
      } else {
        const pick = bot.inventory
          .items()
          .find((i) => PLACEABLE_NAME.test(i.name) && !NOT_PLACEABLE_NAME.test(i.name));
        if (!pick) {
          throw new ToolError(
            "MISSING_ITEM",
            "No placeable block in inventory (cobblestone/dirt/stone/…); pass `block` explicitly.",
          );
        }
        resolved = resolveItem(bot.registry as never, pick.name);
      }
      const have0 = bot.inventory.items().find((i) => i.name === resolved.name);
      if (!have0) throw new ToolError("MISSING_ITEM", `Out of ${resolved.name}.`);

      const h = ctx.locks.begin("build", () => {
        try {
          bot.pathfinder.stop();
          bot.stopDigging();
        } catch {
          /* ignore */
        }
      });
      let placed = 0;
      let failed = 0;
      let ceilingDug = 0;
      let outOfBlocks = false;
      try {
        await bot.equip(resolved.id, "hand");
        for (let i = 1; i <= args.length; i++) {
          if (h.signal.aborted) throw new ToolError("CANCELLED", "pillar_up was cancelled");
          const have = bot.inventory.items().find((it) => it.name === resolved.name);
          if (!have) {
            outOfBlocks = true;
            break;
          }
          const p = bot.entity!.position;
          const fx = Math.floor(p.x);
          const fz = Math.floor(p.z);
          const sy = Math.floor(p.y);

          // 1) clear headroom: the two blocks above the standing block must be air to jump.
          for (const dy of [1, 2]) {
            const b = bot.blockAt(new Vec3(fx, sy + dy, fz));
            if (!isSolid(b)) continue;
            try {
              await equipBestToolFor(bot, b!);
              await withTimeout(bot.dig(b!), 10_000, "dig ceiling");
              ceilingDug++;
            } catch {
              failed++;
            }
          }
          // tool plugin may have swapped the hand; put the pillar block back.
          try {
            await bot.equip(resolved.id, "hand");
          } catch {
            /* keep going */
          }

          // 2) look down, jump, spam-place once per ~tick (~20-25 CPS) at apex, then verify.
          const ref = bot.blockAt(new Vec3(fx, sy, fz));
          await bot.look(bot.entity!.yaw, 1.45, true);
          bot.setControlState("jump", true);
          await sleep(170);
          let okPlace = false;
          const deadline = Date.now() + 700;
          while (!okPlace && Date.now() < deadline) {
            try {
              if (ref) await withTimeout(bot.placeBlock(ref, new Vec3(0, 1, 0)), 120, "place_block");
              okPlace = true;
            } catch {
              /* out of reach / cooldown: retry next tick */
            }
            await sleep(15);
          }
          // confirm the pillar block actually landed AND the bot gained height before the next cycle
          await sleep(150);
          const landed = bot.blockAt(new Vec3(fx, sy + 1, fz));
          const gainedY = bot.entity!.position.y >= sy + 0.6;
          bot.setControlState("jump", false);
          if (okPlace && isSolid(landed) && gainedY) placed++;
          else failed++;
          await sleep(45);
        }
        return {
          ok: true,
          placed,
          failed,
          ceilingDug,
          requested: args.length,
          block: resolved.name,
          startedY: sy0,
          endedY: Math.floor(bot.entity!.position.y),
          outOfBlocks,
        };
      } finally {
        try {
          bot.setControlState("jump", false);
        } catch {
          /* ignore */
        }
        h.release();
      }
    },
  });

  reg({
    name: "drill_down",
    group: "build",
    description:
      "Drill a spiral staircase straight down, like a drill bit: one lap of a 3-block-high ring around (x,z) drops one block per step, producing a walkable zigzag (spiral) stair from topY down to bottomY. The bot repositions onto the previous step, auto-equips tools, and lays a floor block where the step floor is missing. Cancellable; reports dug/placed/skipped/failed.",
    inputSchema: {
      x: z.number().int().describe("Center X of the spiral"),
      z: z.number().int().describe("Center Z of the spiral"),
      topY: z.number().int().describe("Feet Y of the first step (the bot's current feet level)"),
      bottomY: z.number().int().describe("Feet Y of the last step (inclusive)"),
      radius: z.number().int().min(1).max(4).optional().describe("Ring radius (Chebyshev); default 2 => 16 cells per lap"),
      height: z.number().int().min(2).max(4).optional().describe("Headroom cells dug above each step floor (default 3)"),
    },
    annotations: { title: "Drill spiral staircase", destructiveHint: true },
    handler: async (args, ctx) => {
      const bot = ctx.manager.requireBot();
      const ring = ringCells(args.radius ?? 2);
      const head = args.height ?? 3;
      const steps = args.topY - args.bottomY + 1;
      if (steps <= 0) throw new ToolError("INVALID_ARGS", "topY must be >= bottomY");
      const bb = bot as unknown as {
        canDigBlock?: (b: unknown) => boolean;
      };
      const h = ctx.locks.begin("build", () => {
        try {
          bot.pathfinder.stop();
          bot.stopDigging();
        } catch {
          /* ignore */
        }
      });
      let dug = 0;
      let placed = 0;
      let skipped = 0;
      let failed = 0;
      try {
        for (let s = 0; s < steps; s++) {
          if (h.signal.aborted) throw new ToolError("CANCELLED", "build action was cancelled");
          const cell = ring[s % ring.length]!;
          const cx = args.x + cell.dx;
          const cz = args.z + cell.dz;
          const feetY = args.topY - s;
          // stand on the previous step (or near the entry rim for s=0)
          const prev = ring[(s - 1 + ring.length) % ring.length]!;
          const sx = s === 0 ? Math.floor(bot.entity.position.x) : args.x + prev.dx;
          const sz = s === 0 ? Math.floor(bot.entity.position.z) : args.z + prev.dz;
          const sy = s === 0 ? Math.floor(bot.entity.position.y) : feetY + 1;
          try {
            await withTimeout(
              bot.pathfinder.goto(new goals.GoalNear(sx, sy, sz, s === 0 ? 2.5 : 1.2)),
              12000,
              "goto",
            );
          } catch {
            /* no path or timeout: dig from current stand if in reach */
          }
          for (let dy = 0; dy < head; dy++) {
            const pos = new Vec3(cx, feetY + dy, cz);
            let block = bot.blockAt(pos);
            if (!isSolid(block)) {
              skipped++;
              continue;
            }
            try {
              if (bb.canDigBlock && !bb.canDigBlock(block)) {
                await withTimeout(
                  bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 2)),
                  DEFAULT_ACTION_TIMEOUT_MS,
                  "goto",
                );
                block = bot.blockAt(pos);
                if (!isSolid(block)) {
                  skipped++;
                  continue;
                }
              }
              await equipBestToolFor(bot, block!);
              await withTimeout(bot.dig(block!), DEFAULT_ACTION_TIMEOUT_MS, "dig");
              dug++;
            } catch {
              if (h.signal.aborted) throw new ToolError("CANCELLED", "build action was cancelled");
              failed++;
            }
          }
          // lay a floor block if the step floor is missing (cave / opened column below)
          const floor = bot.blockAt(new Vec3(cx, feetY - 1, cz));
          if (!isSolid(floor)) {
            try {
              const mat = bot.inventory
                .items()
                .find((i) => PLACEABLE_NAME.test(i.name) && !NOT_PLACEABLE_NAME.test(i.name));
              if (!mat) throw new ToolError("MISSING_ITEM", "no placeable block for step floor");
              const refs: { ref: Vec3; face: Vec3 }[] = [
                { ref: new Vec3(cx, feetY - 2, cz), face: new Vec3(0, 1, 0) },
                { ref: new Vec3(cx - 1, feetY - 1, cz), face: new Vec3(1, 0, 0) },
                { ref: new Vec3(cx + 1, feetY - 1, cz), face: new Vec3(-1, 0, 0) },
                { ref: new Vec3(cx, feetY - 1, cz - 1), face: new Vec3(0, 0, 1) },
                { ref: new Vec3(cx, feetY - 1, cz + 1), face: new Vec3(0, 0, -1) },
              ];
              await bot.equip(mat, "hand");
              let ok = false;
              for (const { ref, face } of refs) {
                const refBlock = bot.blockAt(ref);
                if (!isSolid(refBlock)) continue;
                try {
                  await withTimeout(bot.placeBlock(refBlock!, face), 2000, "place_block");
                  ok = true;
                  break;
                } catch {
                  /* try next face */
                }
              }
              if (ok) placed++;
              else failed++;
            } catch {
              failed++;
            }
          }
        }
        return {
          ok: true,
          steps,
          dug,
          placed,
          skipped,
          failed,
          startedY: args.topY,
          endedY: args.topY - steps + 1,
        };
      } finally {
        h.release();
      }
    },
  });
}
