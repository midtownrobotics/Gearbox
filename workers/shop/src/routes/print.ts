// SPDX-License-Identifier: AGPL-3.0-only
import { type EdgeServiceBox, edgeService, requireAdmin, requireAuth } from "@g3/auth";
import { type Context, Hono } from "hono";
import { validator } from "hono/validator";
import { createShopDb } from "../db";
import {
  type DiscoveredPrinter,
  MAX_PRINT_BYTES,
  PRINT_CONTENT_TYPES,
  type PrintJob,
  type Printer,
  type PrinterAlert,
  isValidDeviceUri,
  isValidPrinterName,
  parsePrintOptions,
} from "../lib/print-types";
import { SETTING, deleteSetting, getSetting, setSetting } from "../lib/settings";
import { drawingKey } from "../lib/storage";
import type { AppEnv } from "../types";

// Shop's printing (docs/roadmap/edge.md, E.6): its `shop:print` service runs on the team's edge
// boxes its admins chose (Printers page), each with CUPS and its own printers. Nothing is stored
// here: CUPS on each box holds its printers and queue. Lists are gathered from every box running
// printing, each printer and job marked with its box; anything about one printer or job goes to
// its box (`?box=`). Anyone signed in can print; admins manage printers; members cancel only their
// own jobs (jobs are submitted as the member's user id). Shop's default printer (one box and one of
// its printers, chosen with Make default) is where a print without a box goes: Shop's print buttons.
// Kept in Shop's settings; a team without one prints on the first connected box's own default.

type Ctx = Context<AppEnv>;
type Failure = { error: string; status: 400 | 404 | 502 | 503 };

const service = (c: Ctx) => edgeService(c.env, c.get("teamId"), "shop:print");

/** Calls one box's print service and reads its JSON answer. */
async function relay<T>(
  c: Ctx,
  path: string,
  init: Parameters<ReturnType<typeof service>["fetch"]>[1] = {},
): Promise<{ data: T } | Failure> {
  const res = await service(c).fetch(path, init);
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (res.ok) return { data: body };
  const status =
    res.status === 400 ? 400 : res.status === 404 ? 404 : res.status === 503 ? 503 : 502;
  return { error: body.error ?? `Print server error (HTTP ${res.status}).`, status };
}

/** The boxes running printing, connected ones first. */
async function printBoxes(c: Ctx) {
  const boxes = await service(c).boxes();
  return boxes.sort((a, b) => Number(b.connected) - Number(a.connected));
}

/** Asks every box running printing the same thing; boxes that can't answer are listed apart. */
async function fromEveryBox<T>(c: Ctx, path: string) {
  const boxes = await printBoxes(c);
  const answers = await Promise.all(
    boxes.map(async (box) => ({ box, answer: await relay<T>(c, path, { box: box.id }) })),
  );
  return {
    boxes,
    answers: answers.flatMap((a) =>
      "data" in a.answer ? [{ box: a.box, data: a.answer.data }] : [],
    ),
    unavailable: answers.flatMap((a) =>
      "error" in a.answer ? [{ box: a.box.id, boxName: a.box.name, error: a.answer.error }] : [],
    ),
  };
}

const boxParam = (c: Ctx) => c.req.query("box") || undefined;

/** Declares `?box=` (the box a printer or job is on), so the app's typed client can send it. */
const boxQuery = validator("query", (q) => ({
  box: typeof q.box === "string" ? q.box : undefined,
}));

/** Shop's default printer, when an admin chose one. */
async function shopDefault(c: Ctx): Promise<{ box: string; name: string } | null> {
  const raw = await getSetting(
    createShopDb(c.env.SHOP_DB),
    c.get("teamId"),
    SETTING.defaultPrinter,
  );
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { box?: unknown; name?: unknown };
    if (typeof v.box === "string" && typeof v.name === "string" && isValidPrinterName(v.name)) {
      return { box: v.box, name: v.name };
    }
  } catch {}
  return null;
}

/**
 * Where a print without a box goes: Shop's default printer, when its box still runs printing
 * (an error while that box isn't connected: never another box's printer); else the first
 * connected box and its own default printer.
 */
async function defaultTarget(c: Ctx): Promise<{ box: EdgeServiceBox; printer?: string } | Failure> {
  const boxes = await printBoxes(c);
  if (boxes.length === 0) {
    return {
      error: "No edge box runs printing. An admin chooses one on Shop's Printers page.",
      status: 503,
    };
  }
  const chosen = await shopDefault(c);
  const box = chosen && boxes.find((b) => b.id === chosen.box);
  if (chosen && box) {
    if (!box.connected) {
      return {
        error: `Shop's default printer is on ${box.name}, which isn't connected. Try again once it's back, or choose another printer on Print.`,
        status: 503,
      };
    }
    return { box, printer: chosen.name };
  }
  return { box: boxes[0] };
}

/** G3ID display names for user ids (job owners). */
async function userNames(c: Ctx, ids: string[]) {
  if (ids.length === 0) return new Map<string, string>();
  const res = await c.env.G3ID.fetch(
    new Request(`http://g3id/api/auth/users?ids=${encodeURIComponent(ids.join(","))}`, {
      headers: { cookie: c.req.header("Cookie") ?? "" },
    }),
  );
  if (!res.ok) return new Map<string, string>();
  const users = (await res.json()) as { id: string; displayName: string }[];
  return new Map(users.map((u) => [u.id, u.displayName]));
}

/**
 * Queues a file on a box's printer as the signed-in member. `box` and the options' `printer` pick
 * where; without them, the first connected box's default printer.
 */
async function submit(
  c: Ctx,
  query: Record<string, string | undefined>,
  contentType: string,
  body: BodyInit | null,
  box?: string,
) {
  const options = parsePrintOptions({ ...query, user: undefined });
  if (typeof options === "string") return c.json({ ok: false as const, error: options }, 400);
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (!PRINT_CONTENT_TYPES.includes(type as never)) {
    return c.json(
      { ok: false as const, error: "Only PDF, plain text, JPEG, and PNG files can be printed." },
      400,
    );
  }
  let boxId = box;
  if (!boxId) {
    const target = await defaultTarget(c);
    if ("error" in target)
      return c.json({ ok: false as const, error: target.error }, target.status);
    boxId = target.box.id;
    // Shop's default printer, unless the print named one.
    if (target.printer && !options.printer) options.printer = target.printer;
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...options, user: c.get("userId") })) {
    if (v !== undefined) params.set(k, String(v));
  }
  const r = await relay<{ ok: true; jobId: number; printer: string; alerts?: PrinterAlert[] }>(
    c,
    `/jobs?${params}`,
    { method: "POST", headers: { "Content-Type": type }, body, box: boxId, timeoutMs: 60_000 },
  );
  if ("error" in r) return c.json({ ok: false as const, error: r.error }, r.status);
  return c.json({
    ok: true as const,
    jobId: r.data.jobId,
    box: boxId,
    printer: r.data.printer,
    // Problems with the printer right now (out of paper, ...): the job is still queued.
    alerts: r.data.alerts ?? [],
  });
}

/** Shop's own prints: one-sided black and white, with a plain warning for a printer problem. */
async function shopPrint(c: Ctx, title: string, contentType: string, body: BodyInit | null) {
  const res = await submit(
    c,
    { title, sides: "one-sided", color: "monochrome" },
    contentType,
    body,
    boxParam(c),
  );
  const data = (await res.json()) as {
    ok: boolean;
    jobId?: number;
    error?: string;
    alerts?: PrinterAlert[];
  };
  if (!data.ok) {
    return c.json(
      { ok: false as const, error: data.error ?? "Print failed" },
      res.status as 400 | 502 | 503,
    );
  }
  // The job is queued, but it won't come out until a printer problem (out of paper, jam, ...) is
  // fixed. Minor ones like "toner is low" are left out.
  const problems = (data.alerts ?? []).filter((a) => a.severity === "error").map((a) => a.message);
  const warning = problems.length
    ? `The printer needs attention: ${problems.join(", ")}. It'll print once that's fixed.`
    : null;
  return c.json({ ok: true as const, jobId: String(data.jobId), warning });
}

const printerParam = (c: Ctx) => {
  const name = c.req.param("name") ?? "";
  return isValidPrinterName(name) ? name : null;
};

export const printRouter = new Hono<AppEnv>()
  // Shop's print buttons. Body: the file (PDF or plain text); query: `title` (and `box`).
  .post("/", requireAuth, (c) =>
    shopPrint(
      c,
      c.req.query("title") ?? "Shop print",
      c.req.header("Content-Type") ?? "application/pdf",
      c.req.raw.body,
    ),
  )
  // Prints a part revision's released drawing straight from R2 (already barcode-stamped at
  // export), so the PDF crosses the shop's metered internet once, to the box, instead of down to
  // the kiosk and back up again.
  .post("/drawing/:partNumber/:revision", requireAuth, async (c) => {
    const { partNumber, revision } = c.req.param();
    const file = await c.env.DRAWINGS.get(drawingKey(c.get("teamId"), partNumber, revision));
    if (!file) {
      return c.json({ ok: false as const, error: "There's no drawing for this revision." }, 404);
    }
    // Drawings are a few MB at most; read it whole, like the drawing route does.
    return shopPrint(
      c,
      `${partNumber} Rev ${revision}`,
      "application/pdf",
      await file.arrayBuffer(),
    );
  })
  // Every printer on every box running printing, each with its box. `isDefault` marks one printer:
  // where Shop's print buttons print (Shop's default, else the first connected box's own default).
  .get("/printers", requireAuth, async (c) => {
    const [all, chosen] = await Promise.all([
      fromEveryBox<{ printers: Printer[] }>(c, "/printers"),
      shopDefault(c),
    ]);
    const chosenBox = chosen && all.boxes.some((b) => b.id === chosen.box) ? chosen : null;
    const firstBox = all.boxes[0]?.id;
    return c.json({
      boxes: all.boxes,
      printers: all.answers.flatMap(({ box, data }) =>
        data.printers.map((p) => ({
          ...p,
          box: box.id,
          boxName: box.name,
          isDefault: chosenBox
            ? chosenBox.box === box.id && chosenBox.name === p.name
            : box.id === firstBox && p.isDefault,
        })),
      ),
      unavailable: all.unavailable,
    });
  })
  .get("/jobs", requireAuth, async (c) => {
    const all = await fromEveryBox<{ jobs: PrintJob[] }>(c, "/jobs");
    const jobs = all.answers.flatMap(({ box, data }) =>
      data.jobs.map((j) => ({ ...j, box: box.id, boxName: box.name })),
    );
    const names = await userNames(c, [
      ...new Set(jobs.map((j) => j.user).filter((u): u is string => !!u)),
    ]);
    const me = c.get("userId");
    const admin = c.get("userIsAdmin");
    return c.json({
      jobs: jobs.map((j) => ({
        ...j,
        userName: j.user ? (names.get(j.user) ?? null) : null,
        canCancel: admin || j.user === me,
      })),
      unavailable: all.unavailable,
    });
  })
  // Print a document on `?box=`'s `?printer=` (or Shop's default printer). The body is the file;
  // options are query parameters (title, printer, copies, sides, color, media, pageRanges).
  .post("/jobs", requireAuth, async (c) => {
    const length = Number(c.req.header("Content-Length") ?? 0);
    if (length > MAX_PRINT_BYTES) {
      return c.json({ ok: false as const, error: "The file is too large (50 MB max)." }, 400);
    }
    const { box: _box, ...query } = c.req.query();
    return submit(c, query, c.req.header("Content-Type") ?? "", c.req.raw.body, boxParam(c));
  })
  .delete("/jobs/:id", requireAuth, boxQuery, async (c) => {
    const id = Number(c.req.param("id"));
    const box = boxParam(c);
    if (!Number.isInteger(id) || id < 1) return c.json({ error: "Invalid job id." }, 400);
    if (!box) return c.json({ error: "Say which box the job is on." }, 400);
    if (!c.get("userIsAdmin")) {
      // Members can cancel their own jobs only.
      const list = await relay<{ jobs: PrintJob[] }>(c, "/jobs", { box });
      if ("error" in list) return c.json({ error: list.error }, list.status);
      const job = list.data.jobs.find((j) => j.id === id);
      if (!job || job.user !== c.get("userId")) {
        return c.json({ error: "You can only cancel your own print jobs." }, 403);
      }
    }
    // A job on a stuck printer can take a while to stop.
    const r = await relay(c, `/jobs/${id}`, { method: "DELETE", box, timeoutMs: 90_000 });
    if ("error" in r) return c.json({ error: r.error }, r.status);
    return c.json({ ok: true });
  })
  // Admin: find printers on a box's network (mDNS/DNS-SD), takes ~10s.
  .post("/discover", requireAdmin, boxQuery, async (c) => {
    const box = boxParam(c);
    if (!box) return c.json({ error: "Say which box to look from." }, 400);
    const r = await relay<{ printers: DiscoveredPrinter[] }>(c, "/discover", {
      method: "POST",
      box,
      timeoutMs: 45_000,
    });
    if ("error" in r) return c.json({ error: r.error }, r.status);
    return c.json({ printers: r.data.printers });
  })
  .post("/printers", requireAdmin, boxQuery, async (c) => {
    const box = boxParam(c);
    if (!box) return c.json({ error: "Say which box the printer is on." }, 400);
    const v = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const text = (x: unknown) => (typeof x === "string" ? x : undefined);
    const printer = {
      name: text(v.name) ?? "",
      uri: text(v.uri) ?? "",
      description: text(v.description),
      location: text(v.location),
      makeDefault: v.makeDefault === true,
    };
    if (!isValidPrinterName(printer.name)) {
      return c.json({ error: "Name must be 1-64 letters, numbers, - or _." }, 400);
    }
    if (!isValidDeviceUri(printer.uri)) return c.json({ error: "Invalid printer address." }, 400);
    // Setting up a driverless queue asks the printer for its capabilities, which can be slow.
    const r = await relay(c, "/printers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(printer),
      box,
      timeoutMs: 90_000,
    });
    if ("error" in r) return c.json({ error: r.error }, r.status);
    // `makeDefault` is the box's own default (its first printer), not Shop's: adding a printer to
    // another box never moves where Shop's print buttons print.
    return c.json({ ok: true });
  })
  .delete("/printers/:name", requireAdmin, boxQuery, async (c) => {
    const name = printerParam(c);
    const box = boxParam(c);
    if (!name) return c.json({ error: "Invalid printer name." }, 400);
    if (!box) return c.json({ error: "Say which box the printer is on." }, 400);
    // Removing a printer first stops its current job, which can be slow.
    const r = await relay(c, `/printers/${name}`, { method: "DELETE", box, timeoutMs: 90_000 });
    if ("error" in r) return c.json({ error: r.error }, r.status);
    // Shop's default printer gone: its print buttons go back to the first box's own default.
    const chosen = await shopDefault(c);
    if (chosen?.box === box && chosen.name === name) {
      await deleteSetting(createShopDb(c.env.SHOP_DB), c.get("teamId"), SETTING.defaultPrinter);
    }
    return c.json({ ok: true });
  })
  .post("/printers/:name/:action{default|resume|test}", requireAdmin, boxQuery, async (c) => {
    const name = printerParam(c);
    const box = boxParam(c);
    if (!name) return c.json({ error: "Invalid printer name." }, 400);
    if (!box) return c.json({ error: "Say which box the printer is on." }, 400);
    // Longer than the agent's own 75s limit on CUPS commands, so its clearer error wins.
    const action = c.req.param("action");
    const r = await relay(c, `/printers/${name}/${action}`, {
      method: "POST",
      box,
      timeoutMs: 90_000,
    });
    if ("error" in r) return c.json({ error: r.error }, r.status);
    // Make default: the box's own default too, and Shop's, whichever box it's on.
    if (action === "default") await saveShopDefault(c, box, name);
    return c.json({ ok: true });
  });

async function saveShopDefault(c: Ctx, box: string, name: string) {
  await setSetting(
    createShopDb(c.env.SHOP_DB),
    c.get("teamId"),
    SETTING.defaultPrinter,
    JSON.stringify({ box, name }),
  );
}
