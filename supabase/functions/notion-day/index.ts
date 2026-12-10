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
// Bold (2026-12-08): names and items carry `rich`, a list of { t, b } pieces
// (text, bold), when any part is bold; rename, add_item and rename_item take
// it back, so Cmd+B in the calendar shows as bold in Notion.
// Notes (2026-12-09): free notes live in a toggle block named "Notes" in the
// card's page, so they never show on the card. Its lines are text blocks and
// to-dos (a checklist inside notes stays off the card, too). `notes` reads
// them; `set_notes` saves the whole list, editing blocks in place when the
// order allows and rewriting the toggle's lines when it does not.
// Tags (2026-12-08): `schema` lists the Tag options with their Notion colors,
// and `tags` sets a card's tags. Only existing options are offered; new tags
// are made in Notion.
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
    tags: (p.properties.Tag?.multi_select || []).map((o: any) => o.name),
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

// The checklist is the card page's top-level to-do blocks. Other blocks
// (notes, images) stay in Notion; `other` counts them so the page can say so.
async function items(token: string, pageId: string) {
  const res = await notion(token, `blocks/${pageId}/children?page_size=100`, "GET");
  const list = res.results.filter((b: any) => b.type === "to_do" && !b.in_trash);
  return {
    items: list.map((b: any) => ({ id: b.id, text: plain(b.to_do.rich_text), rich: segs(b.to_do.rich_text), checked: !!b.to_do.checked })),
    other: res.results.filter((b: any) => b.type !== "to_do" && !isNotesBox(b)).length,
  };
}

// ----- Notes: the lines inside the card page's "Notes" toggle -----
const isNotesBox = (b: any) => b.type === "toggle" && plain(b.toggle?.rich_text).trim().toLowerCase() === "notes";
function noteLine(b: any) {
  const t = b[b.type];
  if (b.type === "to_do") return { id: b.id, kind: "todo", text: plain(t.rich_text), rich: segs(t.rich_text), checked: !!t.checked };
  if (t && Array.isArray(t.rich_text)) return { id: b.id, kind: "text", type: b.type, text: plain(t.rich_text), rich: segs(t.rich_text) };
  return { id: b.id, kind: "other", label: String(b.type).replace(/_/g, " ") };
}
const noteBlock = (l: any) => l.kind === "todo"
  ? { object: "block", type: "to_do", to_do: { rich_text: richText(l.rich, l.text), checked: !!l.checked } }
  : { object: "block", type: "paragraph", paragraph: { rich_text: richText(l.rich, l.text) } };
const kidsOf = async (token: string, id: string) =>
  (await notion(token, `blocks/${id}/children?page_size=100`, "GET")).results.filter((b: any) => !b.in_trash);

// Save the notes as `want` ([{ k, id?, kind, text, rich, checked }], in order).
// Returns [{ k, id }] so the page can match its lines to Notion blocks.
async function setNotes(token: string, pageId: string, want: any[]) {
  const top = await kidsOf(token, pageId);
  let box = top.find(isNotesBox);
  const fresh = want.filter((l) => l.kind !== "other");
  if (!box) {
    if (!fresh.length) return [];
    const res = await notion(token, `blocks/${pageId}/children`, "PATCH", {
      children: [{ object: "block", type: "toggle", toggle: { rich_text: text("Notes"), children: fresh.map(noteBlock) } }],
    });
    const made = await kidsOf(token, res.results[0].id);
    return fresh.map((l, i) => ({ k: l.k, id: made[i]?.id }));
  }
  if (!want.length) { await notion(token, `blocks/${box.id}`, "DELETE"); return []; }
  const kids = await kidsOf(token, box.id);
  const byId = new Map(kids.map((k: any) => [k.id, k]));
  // A line keeps its block while the kind (text or to-do) is unchanged.
  const kept = want.map((l) => { const k = l.id && byId.get(l.id); return k && noteLine(k).kind === l.kind ? k : null; });
  const keptIds = kept.filter(Boolean).map((k: any) => k.id);
  const firstNew = kept.findIndex((k) => !k);
  const inOrder = keptIds.join() === kids.filter((k: any) => keptIds.includes(k.id)).map((k: any) => k.id).join()
    && (firstNew < 0 || kept.slice(firstNew).every((k) => !k));
  if (inOrder) {
    for (const k of kids) if (!keptIds.includes(k.id)) await notion(token, `blocks/${k.id}`, "DELETE");
    for (let i = 0; i < want.length; i++) {
      const l = want[i], k: any = kept[i];
      if (!k || l.kind === "other") continue;
      const cur: any = noteLine(k);
      if (cur.text === l.text && JSON.stringify(cur.rich || null) === JSON.stringify(l.rich || null)
          && (l.kind !== "todo" || cur.checked === !!l.checked)) continue;
      const body: any = { rich_text: richText(l.rich, l.text) };
      if (k.type === "to_do") body.checked = !!l.checked;
      await notion(token, `blocks/${k.id}`, "PATCH", { [k.type]: body });
    }
    const tail = firstNew < 0 ? [] : want.slice(firstNew);
    const added = tail.length ? (await notion(token, `blocks/${box.id}/children`, "PATCH", { children: tail.map(noteBlock) })).results : [];
    return [...want.map((l, i) => kept[i] ? { k: l.k, id: (kept[i] as any).id } : null).filter(Boolean),
            ...tail.map((l, i) => ({ k: l.k, id: added[i]?.id }))];
  }
  // Lines moved, were inserted in the middle or changed kind: rewrite them in order.
  for (const k of kids) if (noteLine(k).kind !== "other") await notion(token, `blocks/${k.id}`, "DELETE");
  const added = (await notion(token, `blocks/${box.id}/children`, "PATCH", { children: fresh.map(noteBlock) })).results;
  return fresh.map((l, i) => ({ k: l.k, id: added[i]?.id }));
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
      const cards = await query(token, { or: ["Now", "Today"].map((s) => ({ property: "Status", status: { equals: s } })) });
      return json({ cards });
    }

    // Placing, moving or removing a block: the card's date becomes that plain
    // day. A card placed on today's timeline from another column moves to Today.
    if (action === "schedule" || action === "unschedule") {
      const properties: any = { date: { date: { start: b.day } } };
      if (b.status && STATUSES.includes(b.status)) properties.Status = { status: { name: b.status } };
      await notion(token, `pages/${need(b.id, "id")}`, "PATCH", { properties });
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
      const cards = await query(token, undefined);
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

    if (action === "create") {
      const title = String(b.title || "").trim();
      if (!title || !STATUSES.includes(b.status)) return json({ error: "bad_request" }, 400);
      const p = await notion(token, "pages", "POST", {
        parent: { type: "data_source_id", data_source_id: DS },
        properties: { Name: { title: text(title) }, Status: { status: { name: b.status } } },
      });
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
      // `after` (an item id) puts the new item right below that item;
      // without it the item goes at the end of the page.
      const body: any = { children: [{ object: "block", type: "to_do", to_do: { rich_text: richText(b.rich, t), checked: false } }] };
      if (b.after) body.position = { type: "after_block", after_block: { id: need(b.after, "after") } };
      const res = await notion(token, `blocks/${need(b.id, "id")}/children`, "PATCH", body);
      const blk = b.after ? res.results[0] : res.results[res.results.length - 1];
      return json({ item: { id: blk.id, text: plain(blk.to_do.rich_text), rich: segs(blk.to_do.rich_text), checked: false } });
    }

    if (action === "check_item") {
      await notion(token, `blocks/${need(b.item, "item")}`, "PATCH", { to_do: { checked: !!b.checked } });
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
      return json({ notes: box ? (await kidsOf(token, box.id)).map(noteLine) : [] });
    }

    if (action === "set_notes") {
      const want = (Array.isArray(b.lines) ? b.lines : []).slice(0, 100).filter((l: any) => l && (
        ((l.kind === "text" || l.kind === "todo") && typeof l.text === "string" && l.text.trim())
        || (l.kind === "other" && typeof l.id === "string")));
      want.forEach((l: any) => { if (l.id && !ID.test(l.id)) l.id = null; l.text = String(l.text || "").slice(0, 2000); });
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
