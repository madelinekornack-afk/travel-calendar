// Reads and writes Madeline's Notion to-do board ("To Do: One at a time") for
// the calendar's Day and Board tabs. Notion is the only place cards live: the
// calendar is a live view of it, so there is nothing to keep in sync.
//
// Day tab: Now + Today cards; placing a block sets the card's date to that
// plain day (no times on Notion cards, her ask 2026-12-06); ✓ marks it Done.
// Board tab (2026-12-08): every card in its column, Done included, plus add,
// rename, move between columns, delete (to Notion's trash, so Undo can
// restore it) and a checklist inside each card. Checklist items are Notion
// to-do blocks in the card's page, so the Notion app shows the same list
// when the card is opened.
// Sub-items (2026-12-09): to-dos nested in to-dos come back with a `depth`;
// `move_item` reorders and indents (copy to the new spot, then delete).
// Grey items (2026-12-09): an item she cannot start yet is a to-do with gray
// text in Notion; it comes back with `grey`, and `grey_item` sets it.
// Bold (2026-12-08): names and items carry `rich`, a list of { t, b } pieces
// (text, bold), when any part is bold; rename, add_item and rename_item take
// it back, so Cmd+B in the calendar shows as bold in Notion.
// Notes (2026-12-09): free notes live in a toggle block named "Notes" in the
// card's page, so they never show on the card. Its lines are text blocks and
// to-dos (a checklist inside notes stays off the card, too). `notes` reads
// them; `set_notes` saves the whole list, editing blocks in place when the
// order allows and rewriting the toggle's lines when it does not.
// Nested notes (2026-12-12): note lines carry a `depth`, like checklist items.
// Colors (2026-12-13): `color` saves a color picked in the calendar in the
// card's "Color" text property; cards come back with `color`.
// Tags (2026-12-08): `schema` lists the Tag options with their Notion colors,
// and `tags` sets a card's tags. Only existing options are offered; new tags
// are made in Notion.
// Dates (her rule 2026-12-17): no card outside Done is ever without a date.
// `create` dates a new card (today unless a day is sent), and `list` and
// `board` give today's date to any open card made without one, as cards
// added in the Notion app or on the phone are.
// Leftovers (her ask 2026-12-21): an open card still dated a past day rolls
// to today the same way, so what is left at the end of a day is on the next
// day's list from midnight. The 5 AM task notion-todo-roll-dates does the
// same for a day the calendar is not opened.
// Back to Today (her ask 2026-12-18): a Now or Today card the calendar sends
// to Next because its day is later comes back to Today on that day. Table
// card_returns (RLS on, no policies: only this function reads it) holds
// those cards. `schedule` and `create` record one, `move` (a column she
// picked by hand) forgets it, and `board` brings back the ones due.
//
// The Notion key comes from the NOTION_TOKEN secret, or else from app_secrets
// (RLS on, no policies, so only this function's service role can read it);
// she pastes it once in the calendar. JWT verification is off so the
// browser's CORS preflight gets through; every request must instead carry the
// calendar passphrase (x-trip-key), checked by reading one trips row under
// its RLS policy.
//
// This file is a copy of the deployed function, kept in the repo so changes
// are reviewed. Deploy it with the Supabase CLI or MCP; a push does not.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const DB = "2378bc5c5ff480d7a1d1ea10fd8e6b28";
const DS = "2378bc5c-5ff4-81d8-bce9-000beb4713a9"; // the board's one data source
const NOTION_VERSION = "2026-03-11";
const STATUSES = ["Now", "Today", "Next", "Paused", "Backlog", "Done"];
const ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-trip-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

class NotionError extends Error {
  constructor(message: string, public status: number, public code: string) { super(message); }
}

async function getToken(): Promise<string | null> {
  const env = Deno.env.get("NOTION_TOKEN");
  if (env) return env;
  const { data } = await admin.from("app_secrets").select("value").eq("name", "notion_token").maybeSingle();
  return data?.value || null;
}

async function notion(token: string, path: string, method: string, body?: unknown) {
  const r = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new NotionError(data.message || `Notion ${r.status}`, r.status, data.code || "");
  return data;
}

const plain = (rt: any[] = []) => rt.map((t: any) => t.plain_text).join("");
const text = (s: string) => [{ type: "text", text: { content: s.slice(0, 2000) } }];
// Notion rich text -> [{ t, b }] pieces, or undefined when nothing is bold.
function segs(rt: any[] = []) {
  const out: { t: string; b: boolean }[] = [];
  for (const x of rt) {
    const b = !!x.annotations?.bold, t = x.plain_text || "";
    const last = out[out.length - 1];
    if (last && last.b === b) last.t += t; else out.push({ t, b });
  }
  return out.some((p) => p.b) ? out : undefined;
}
// [{ t, b }] pieces -> Notion rich text; plain text when no pieces are sent.
function richText(rich: unknown, fallback: string) {
  const parts = Array.isArray(rich)
    ? rich.filter((p: any) => p && typeof p.t === "string" && p.t).slice(0, 100)
      .map((p: any) => ({ type: "text", text: { content: p.t.slice(0, 2000) }, annotations: { bold: !!p.b } }))
    : [];
  return parts.length ? parts : text(fallback);
}
const need = (v: unknown, what: string) => {
  if (typeof v !== "string" || !ID.test(v)) throw new NotionError(`bad ${what}`, 400, "bad_request");
  return v;
};

function card(p: any) {
  return {
    id: p.id,
    title: plain(p.properties.Name?.title),
    rich: segs(p.properties.Name?.title),
    status: p.properties.Status?.status?.name,
    date: p.properties.date?.date?.start || null,
    end: p.properties.date?.date?.end || undefined,
    tags: (p.properties.Tag?.multi_select || []).map((o: any) => o.name),
    color: plain(p.properties.Color?.rich_text) || undefined,
    url: p.url,
    created: p.created_time,
    edited: p.last_edited_time,
  };
}

async function query(token: string, filter: unknown) {
  const out: any[] = [];
  let cursor: string | undefined;
  do {
    const res = await notion(token, `data_sources/${DS}/query`, "POST", {
      filter,
      sorts: [{ property: "date", direction: "ascending" }],
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    out.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return out.map(card);
}

// Her day, not the server's: Notion dates are plain days in Pacific time.
const PT = "America/Los_Angeles";
const todayPT = () => new Date().toLocaleDateString("en-CA", { timeZone: PT });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// A Notion date as it reads in Pacific time: "2026-12-21", or
// "2026-12-21T10:15:00" when it has a time.
const wall = (s: string) => DAY.test(s) ? s : new Date(s).toLocaleString("sv-SE", { timeZone: PT }).replace(" ", "T");
// A date moved to start on `day`, with its time of day and length kept.
function movedTo(day: string, start: string, end?: string) {
  const by = Date.parse(day) - Date.parse(wall(start).slice(0, 10));
  const move = (s: string) => new Date(Date.parse(wall(s).slice(0, 10)) + by).toISOString().slice(0, 10) + wall(s).slice(10);
  return { start: move(start), end: end ? move(end) : null, ...(DAY.test(start) ? {} : { time_zone: PT }) };
}
// Gives today's date to every open card that has none or a past one, five at
// a time (Notion limits how fast). A card Notion will not change keeps what
// it has until the next load.
async function dateToday(token: string, cards: any[]) {
  const today = todayPT();
  const due = cards.filter((c) => c.status !== "Done" && (!c.date || wall(c.date).slice(0, 10) < today));
  for (let i = 0; i < due.length; i += 5) {
    await Promise.all(due.slice(i, i + 5).map(async (c) => {
      try {
        const p = await notion(token, `pages/${c.id}`, "PATCH", { properties: { date: { date: movedTo(today, c.date || today, c.end) } } });
        Object.assign(c, { date: card(p).date, end: card(p).end });
      } catch { /* tried again on the next load */ }
    }));
  }
  return cards;
}

// Records, moves or forgets a card's return to Today after a date change.
// `status` is what the page sent: "Next" with a later day records it; any
// other status, or today or a past day, forgets it; with no status a card
// already waiting keeps waiting, for its new day.
async function keepReturn(id: string, status: unknown, day: unknown) {
  const later = typeof day === "string" && DAY.test(day) && day > todayPT();
  const rows = admin.from("card_returns");
  const { error } = status === "Next" && later ? await rows.upsert({ card_id: id, day })
    : status || !later ? await rows.delete().eq("card_id", id)
    : await rows.update({ day }).eq("card_id", id);
  if (error) console.error("card_returns:", error.message);
}
// Cards whose day has come go back to Today, unless she moved them out of
// Next by hand since. A card Notion will not change waits for the next load.
async function returnDue(token: string, cards: any[]) {
  const { data, error } = await admin.from("card_returns").select("card_id").lte("day", todayPT());
  if (error) { console.error("card_returns:", error.message); return cards; }
  await Promise.all((data || []).map(async ({ card_id }) => {
    const c = cards.find((x) => x.id === card_id);
    try {
      if (c?.status === "Next") {
        await notion(token, `pages/${c.id}`, "PATCH", { properties: { Status: { status: { name: "Today" } } } });
        c.status = "Today";
      }
      await admin.from("card_returns").delete().eq("card_id", card_id);
    } catch { /* tried again on the next load */ }
  }));
  return cards;
}

// The checklist is the card page's to-do blocks: top-level ones and the
// sub-items nested in them (made with Tab, 2026-12-09), as one list in page
// order where `depth` 0 is top level. Other blocks (notes, images) stay in
// Notion; `other` counts them so the page can say so.
async function items(token: string, pageId: string) {
  const out: any[] = [];
  let other = 0;
  const walk = async (id: string, depth: number) => {
    for (const b of await kidsOf(token, id)) {
      if (b.type !== "to_do") { if (depth || !isNotesBox(b)) other++; continue; }
      out.push({ id: b.id, text: plain(b.to_do.rich_text), rich: segs(b.to_do.rich_text), checked: !!b.to_do.checked, depth,
        grey: String(b.to_do.color || "").startsWith("gray") || undefined });
      if (b.has_children && depth < 5) await walk(b.id, depth + 1);
    }
  };
  await walk(pageId, 0);
  return { items: out, other };
}

// Where an added or moved item goes: under `parent` (an item, for a
// sub-item; else the page `id`), right below the item `after`, first when
// `start` is set, or else at the end (no `position`).
function placeOf(b: any) {
  const parent = b.parent ? need(b.parent, "parent") : need(b.id, "id");
  const position = b.after ? { type: "after_block", after_block: { id: need(b.after, "after") } }
    : b.start ? { type: "start" } : null;
  return { parent, position };
}

// ----- Moving items (drag, Tab and Shift+Tab) -----
// Notion cannot move a block, so an item moves by copying it, with its
// sub-items, to the new spot and then deleting the original. Text keeps its
// bold, links, mentions and colors; checked items stay checked.
const COPYABLE = ["to_do", "paragraph", "bulleted_list_item", "numbered_list_item", "quote", "toggle"];
async function readTree(token: string, blk: any): Promise<any> {
  if (!COPYABLE.includes(blk.type)) {
    throw new NotionError("it holds a block the calendar cannot copy; move it in Notion", 400, "bad_request");
  }
  const kids = [];
  if (blk.has_children) for (const k of await kidsOf(token, blk.id)) kids.push(await readTree(token, k));
  return { blk, kids };
}
function copyRich(rt: any[] = []) {
  return rt.map((x: any) => {
    const annotations = x.annotations;
    if (x.type === "text") return { type: "text", text: { content: x.text.content, link: x.text.link }, annotations };
    if (x.type === "equation") return { type: "equation", equation: { expression: x.equation.expression }, annotations };
    const m = x.mention || {};
    if (["page", "database", "date"].includes(m.type)) return { type: "mention", mention: { type: m.type, [m.type]: m[m.type] }, annotations };
    if (m.type === "user" && m.user?.id) return { type: "mention", mention: { type: "user", user: { id: m.user.id } }, annotations };
    return { type: "text", text: { content: x.plain_text || "", link: x.href ? { url: x.href } : null }, annotations };
  });
}
function blockOf(node: any) {
  const type = node.blk.type, d = node.blk[type];
  const body: any = { rich_text: copyRich(d.rich_text), color: d.color || "default" };
  if (type === "to_do") body.checked = !!d.checked;
  return { object: "block", type, [type]: body };
}
// Writes `nodes` under `parentId` (at `position`, or the end) and records
// each old block id -> new block id in `ids`.
async function writeTree(token: string, parentId: string, nodes: any[], position: any, ids: Record<string, string>) {
  const res = await notion(token, `blocks/${parentId}/children`, "PATCH",
    { children: nodes.map(blockOf), ...(position ? { position } : {}) });
  const made = position ? res.results.slice(0, nodes.length) : res.results.slice(-nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    ids[nodes[i].blk.id] = made[i].id;
    if (nodes[i].kids.length) await writeTree(token, made[i].id, nodes[i].kids, null, ids);
  }
}

// ----- Notes: the lines inside the card page's "Notes" toggle -----
// Lines can nest, as in Notion: Tab in the calendar puts a line under the
// one above it (her ask 2026-12-12). They come back as one list in page
// order, where `depth` 0 is top level.
const isNotesBox = (b: any) => b.type === "toggle" && plain(b.toggle?.rich_text).trim().toLowerCase() === "notes";
function noteLine(b: any) {
  const t = b[b.type];
  if (b.type === "to_do") return { id: b.id, kind: "todo", text: plain(t.rich_text), rich: segs(t.rich_text), checked: !!t.checked };
  if (t && Array.isArray(t.rich_text)) return { id: b.id, kind: "text", type: b.type, text: plain(t.rich_text), rich: segs(t.rich_text) };
  return { id: b.id, kind: "other", label: String(b.type).replace(/_/g, " ") };
}
const kidsOf = async (token: string, id: string) =>
  (await notion(token, `blocks/${id}/children?page_size=100`, "GET")).results.filter((b: any) => !b.in_trash);
// Every line in the toggle, sub-lines included; `blk` and `parent` stay here.
async function noteTree(token: string, boxId: string) {
  const out: any[] = [];
  const walk = async (id: string, depth: number) => {
    for (const b of await kidsOf(token, id)) {
      const l: any = { ...noteLine(b), depth, parent: id, blk: b };
      out.push(l);
      if (b.has_children && l.kind !== "other" && depth < 8) await walk(b.id, depth + 1);
    }
  };
  await walk(boxId, 0);
  return out;
}
// A new block for line `l`. When it replaces block `was` (the line moved), it
// keeps that block's type and color, and its links and mentions when the
// text did not change.
function noteBlock(l: any, was?: any) {
  const type = l.kind === "todo" ? "to_do" : was && was.blk.type !== "to_do" && COPYABLE.includes(was.blk.type) ? was.blk.type : "paragraph";
  const same = was && was.blk.type === type && was.text === l.text && JSON.stringify(was.rich || null) === JSON.stringify(l.rich || null);
  const body: any = { rich_text: same ? copyRich(was.blk[type]?.rich_text) : richText(l.rich, l.text) };
  if (was?.blk[type]?.color) body.color = was.blk[type].color;
  if (type === "to_do") body.checked = !!l.checked;
  return { object: "block", type, [type]: body };
}
// Write `lines` (top level first, then each line's sub-lines) at the end of
// `boxId`. Returns [{ k, id }].
async function writeNotes(token: string, boxId: string, lines: any[], was: Map<string, any>) {
  const roots: any[] = [], stack: any[] = [];
  for (const l of lines) {
    const node = { l, kids: [] as any[] };
    stack.length = Math.min(stack.length, l.depth);
    (stack.length ? stack[stack.length - 1].kids : roots).push(node);
    stack.push(node);
  }
  const out: any[] = [];
  const write = async (parentId: string, nodes: any[]) => {
    const res = await notion(token, `blocks/${parentId}/children`, "PATCH",
      { children: nodes.map((n) => noteBlock(n.l, was.get(n.l.id))) });
    const made = res.results.slice(-nodes.length);
    for (let i = 0; i < nodes.length; i++) {
      out.push({ k: nodes[i].l.k, id: made[i].id });
      if (nodes[i].kids.length) await write(made[i].id, nodes[i].kids);
    }
  };
  if (roots.length) await write(boxId, roots);
  return out;
}

// Save the notes as `want` ([{ k, id?, kind, text, rich, checked, depth }],
// in order). Returns [{ k, id }] so the page can match its lines to blocks.
// Text changes and added or removed lines are made in place. A line that
// changed level or place, or changed kind, cannot move in Notion, so then
// the lines are written again in order.
async function setNotes(token: string, pageId: string, want: any[]) {
  const top = await kidsOf(token, pageId);
  const box = top.find(isNotesBox);
  const cur = box ? await noteTree(token, box.id) : [];
  const byId = new Map(cur.map((c) => [c.blk.id, c]));
  // A line from a page that sends no depth keeps its level.
  want = want.filter((l) => l.kind !== "other" || byId.has(l.id));
  want.forEach((l, i) => {
    const prev = want[i - 1], had = l.id && byId.get(l.id);
    const max = !prev ? 0 : prev.kind === "other" ? prev.depth : prev.depth + 1;
    const d = Number.isInteger(l.depth) ? l.depth : had ? had.depth : 0;
    l.depth = Math.max(0, Math.min(max, d));
  });
  const fresh = want.filter((l) => l.kind !== "other");
  if (!box) {
    if (!fresh.length) return [];
    const res = await notion(token, `blocks/${pageId}/children`, "PATCH",
      { children: [{ object: "block", type: "toggle", toggle: { rich_text: text("Notes") } }] });
    return writeNotes(token, res.results[0].id, fresh, byId);
  }
  if (!want.length) { await notion(token, `blocks/${box.id}`, "DELETE"); return []; }

  // A line keeps its block while the kind (text or to-do) is unchanged.
  const kept = want.map((l) => { const c = l.id && byId.get(l.id); return c && c.kind === l.kind ? c : null; });
  const parentAt = want.map((l, i) => { for (let j = i - 1; j >= 0; j--) if (want[j].depth < l.depth) return j; return -1; });
  const keptIds = kept.filter(Boolean).map((c: any) => c.blk.id);
  const inPlace = kept.every((c: any, i) => !c || c.parent === (parentAt[i] < 0 ? box.id : kept[parentAt[i]]?.blk.id))
    && keptIds.join() === cur.filter((c) => keptIds.includes(c.blk.id)).map((c) => c.blk.id).join();
  if (inPlace) {
    // Removed lines go (a removed line's sub-lines go with it).
    for (const c of cur) {
      if (!keptIds.includes(c.blk.id) && (c.parent === box.id || keptIds.includes(c.parent))) {
        await notion(token, `blocks/${c.blk.id}`, "DELETE");
      }
    }
    const ids: string[] = [];
    for (let i = 0; i < want.length; i++) {
      const l = want[i], c: any = kept[i];
      if (c) {
        ids[i] = c.blk.id;
        if (l.kind === "other" || (c.text === l.text && JSON.stringify(c.rich || null) === JSON.stringify(l.rich || null)
            && (l.kind !== "todo" || c.checked === !!l.checked))) continue;
        const body: any = { rich_text: richText(l.rich, l.text) };
        if (c.blk.type === "to_do") body.checked = !!l.checked;
        await notion(token, `blocks/${c.blk.id}`, "PATCH", { [c.blk.type]: body });
        continue;
      }
      // A new line goes right after the line above it at its level, or first
      // under its parent.
      let after = -1;
      for (let j = i - 1; j > parentAt[i]; j--) if (want[j].depth === l.depth) { after = j; break; }
      const res = await notion(token, `blocks/${parentAt[i] < 0 ? box.id : ids[parentAt[i]]}/children`, "PATCH", {
        children: [noteBlock(l)],
        position: after >= 0 ? { type: "after_block", after_block: { id: ids[after] } } : { type: "start" },
      });
      ids[i] = res.results[0].id;
    }
    return want.map((l, i) => ({ k: l.k, id: ids[i] })).filter((x, i) => want[i].kind !== "other");
  }
  // Lines moved, changed level or changed kind: write them again in order.
  // Top-level blocks the calendar cannot show (images, tables) stay; one
  // nested inside a line would be lost, so then nothing changes.
  if (cur.some((c) => c.kind === "other" && c.depth > 0)) {
    throw new NotionError("the notes hold a block the calendar cannot copy; change them in Notion", 400, "bad_request");
  }
  for (const c of cur) if (c.depth === 0 && c.kind !== "other") await notion(token, `blocks/${c.blk.id}`, "DELETE");
  return writeNotes(token, box.id, fresh, byId);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const key = req.headers.get("x-trip-key") || "";
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { "x-trip-key": key } },
  });
  const { data: probe } = await sb.from("trips").select("id").limit(1);
  if (!probe || !probe.length) return json({ error: "bad_key" }, 401);

  try {
    const b = await req.json().catch(() => ({}));
    const { action } = b;

    if (action === "set_token") {
      const t = String(b.token || "").trim();
      if (!t) return json({ error: "empty" }, 400);
      try { await notion(t, `databases/${DB}`, "GET"); }
      catch (e) { return json({ error: "Notion did not accept that key: " + (e as Error).message }, 400); }
      const { error } = await admin.from("app_secrets").upsert({ name: "notion_token", value: t, updated_at: new Date().toISOString() });
      if (error) throw error;
      return json({ ok: true });
    }

    const token = await getToken();
    if (!token) return json({ error: "no_token" });

    // ----- Day tab (unchanged behavior) -----
    if (!action || action === "list") {
      const cards = await dateToday(token, await query(token, { or: ["Now", "Today"].map((s) => ({ property: "Status", status: { equals: s } })) }));
      return json({ cards });
    }

    // Placing, moving or removing a block: the card's date becomes that plain
    // day. A card placed on today's timeline from another column moves to Today.
    if (action === "schedule" || action === "unschedule") {
      const properties: any = { date: { date: { start: b.day } } };
      if (b.status && STATUSES.includes(b.status)) properties.Status = { status: { name: b.status } };
      await notion(token, `pages/${need(b.id, "id")}`, "PATCH", { properties });
      await keepReturn(b.id, b.status, b.day);
      return json({ ok: true });
    }

    if (action === "done" || action === "undone") {
      await notion(token, `pages/${need(b.id, "id")}`, "PATCH", {
        properties: { Status: { status: { name: action === "done" ? "Done" : "Today" } } },
      });
      return json({ ok: true });
    }

    // ----- Board tab -----
    // Every card, Done included: her Notion board shows a Done column (2026-12-08).
    if (action === "board") {
      const cards = await returnDue(token, await dateToday(token, await query(token, undefined)));
      return json({ cards, at: new Date().toISOString() });
    }

    if (action === "schema") {
      const ds = await notion(token, `data_sources/${DS}`, "GET");
      const tags = (ds.properties?.Tag?.multi_select?.options || []).map((o: any) => ({ name: o.name, color: o.color }));
      return json({ tags });
    }

    if (action === "tags") {
      const names = Array.isArray(b.tags) ? b.tags.filter((t: unknown) => typeof t === "string" && t.trim()).slice(0, 20) : null;
      if (!names) return json({ error: "bad_request" }, 400);
      const p = await notion(token, `pages/${need(b.id, "id")}`, "PATCH", {
        properties: { Tag: { multi_select: names.map((name: string) => ({ name: name.slice(0, 100) })) } },
      });
      return json({ card: card(p) });
    }

    // A color picked in the calendar (teal, blue, ...), kept in the card's
    // "Color" text property; empty clears it.
    if (action === "color") {
      const color = String(b.color || "").trim().slice(0, 20);
      const p = await notion(token, `pages/${need(b.id, "id")}`, "PATCH",
        { properties: { Color: { rich_text: color ? text(color) : [] } } });
      return json({ card: card(p) });
    }

    if (action === "create") {
      const title = String(b.title || "").trim();
      if (!title || !STATUSES.includes(b.status)) return json({ error: "bad_request" }, 400);
      const day = DAY.test(String(b.day || "")) ? b.day : todayPT();
      const p = await notion(token, "pages", "POST", {
        parent: { type: "data_source_id", data_source_id: DS },
        properties: { Name: { title: text(title) }, Status: { status: { name: b.status } }, date: { date: { start: day } } },
      });
      if (b.status === "Next" && day > todayPT()) await keepReturn(p.id, "Next", day);
      return json({ card: card(p) });
    }

    if (action === "rename") {
      const title = String(b.title || "").trim();
      if (!title) return json({ error: "bad_request" }, 400);
      const p = await notion(token, `pages/${need(b.id, "id")}`, "PATCH", { properties: { Name: { title: richText(b.rich, title) } } });
      return json({ card: card(p) });
    }

    if (action === "move") {
      if (!STATUSES.includes(b.status)) return json({ error: "bad_request" }, 400);
      const p = await notion(token, `pages/${need(b.id, "id")}`, "PATCH", { properties: { Status: { status: { name: b.status } } } });
      await keepReturn(p.id, b.status, null);
      return json({ card: card(p) });
    }

    if (action === "delete" || action === "restore") {
      const p = await notion(token, `pages/${need(b.id, "id")}`, "PATCH", { in_trash: action === "delete" });
      return json({ card: card(p) });
    }

    // Checklists. `ids` reads several cards' items in one call (at most 10).
    if (action === "items") {
      const ids: string[] = Array.isArray(b.ids) ? b.ids.slice(0, 10) : [need(b.id, "id")];
      const out: Record<string, unknown> = {};
      for (const id of ids) {
        try { out[id] = await items(token, need(id, "id")); }
        catch (e) {
          if (e instanceof NotionError && e.status === 404) out[id] = { gone: true };
          else if (e instanceof NotionError && (e.status === 429 || e.status === 401)) throw e;
          else out[id] = { error: (e as Error).message };
        }
      }
      return json({ items: out });
    }

    if (action === "add_item") {
      const t = String(b.text || "").trim();
      if (!t) return json({ error: "bad_request" }, 400);
      // The new item goes where `parent`, `after` and `start` say (placeOf).
      const { parent, position } = placeOf(b);
      const res = await notion(token, `blocks/${parent}/children`, "PATCH", {
        children: [{ object: "block", type: "to_do", to_do: { rich_text: richText(b.rich, t), checked: false } }],
        ...(position ? { position } : {}),
      });
      const blk = position ? res.results[0] : res.results[res.results.length - 1];
      return json({ item: { id: blk.id, text: plain(blk.to_do.rich_text), rich: segs(blk.to_do.rich_text), checked: false } });
    }

    // Move an item, with its sub-items, under `parent` (an item, or the page
    // when unset): right below `after`, first when `start` is set, or last.
    // `adopt` lists items that come along as its last sub-items (Shift+Tab
    // takes the items below it, as Notion does, so the order stays put).
    // Returns { ids: { old id: new id } } for every copied block.
    if (action === "move_item") {
      const item = await notion(token, `blocks/${need(b.item, "item")}`, "GET");
      if (item.type !== "to_do") return json({ error: "bad item" }, 400);
      const tree = await readTree(token, item);
      const adopt: any[] = [];
      for (const id of Array.isArray(b.adopt) ? b.adopt.slice(0, 50) : []) {
        adopt.push(await readTree(token, await notion(token, `blocks/${need(id, "adopt")}`, "GET")));
      }
      tree.kids.push(...adopt);
      const { parent, position } = placeOf(b);
      const ids: Record<string, string> = {};
      await writeTree(token, parent, [tree], position, ids);
      await notion(token, `blocks/${item.id}`, "DELETE");
      for (const a of adopt) await notion(token, `blocks/${a.blk.id}`, "DELETE");
      return json({ ids });
    }

    if (action === "check_item") {
      await notion(token, `blocks/${need(b.item, "item")}`, "PATCH", { to_do: { checked: !!b.checked } });
      return json({ ok: true });
    }

    if (action === "grey_item") {
      await notion(token, `blocks/${need(b.item, "item")}`, "PATCH", { to_do: { color: b.grey ? "gray" : "default" } });
      return json({ ok: true });
    }

    if (action === "rename_item") {
      const t = String(b.text || "").trim();
      if (!t) return json({ error: "bad_request" }, 400);
      await notion(token, `blocks/${need(b.item, "item")}`, "PATCH", { to_do: { rich_text: richText(b.rich, t) } });
      return json({ ok: true });
    }

    if (action === "delete_item") {
      await notion(token, `blocks/${need(b.item, "item")}`, "DELETE");
      return json({ ok: true });
    }

    if (action === "notes") {
      const box = (await kidsOf(token, need(b.id, "id"))).find(isNotesBox);
      return json({ notes: box ? (await noteTree(token, box.id)).map(({ blk: _b, parent: _p, ...l }) => l) : [] });
    }

    if (action === "set_notes") {
      const want = (Array.isArray(b.lines) ? b.lines : []).slice(0, 100).filter((l: any) => l && (
        ((l.kind === "text" || l.kind === "todo") && typeof l.text === "string" && l.text.trim())
        || (l.kind === "other" && typeof l.id === "string")));
      want.forEach((l: any) => {
        if (l.id && !ID.test(l.id)) l.id = null;
        l.text = String(l.text || "").slice(0, 2000);
        if (l.depth != null) l.depth = Math.max(0, Math.min(8, Math.floor(Number(l.depth)) || 0));
      });
      return json({ ids: await setNotes(token, need(b.id, "id"), want) });
    }

    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    // An expired or revoked key: the page shows the paste box again.
    if (e instanceof NotionError && e.status === 401) return json({ error: "expired_key" });
    if (e instanceof NotionError && e.status === 429) return json({ error: "rate_limited" }, 429);
    if (e instanceof NotionError && e.code === "bad_request") return json({ error: e.message }, 400);
    return json({ error: String((e as Error).message || e) }, 502);
  }
});
