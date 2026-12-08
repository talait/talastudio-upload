import { closeClient, one, requestStore, restFeed, sql, tooManyConnections, type Env } from './db';
import { createTextFile, ensureFolder, fileStream, getFile, startResumable, thumbnail } from './google';
import { verifyGithubOidc } from './oidc';
import { signInstaller } from './sign';

/**
 * upload.talastudio.net: the server of the TalaStudio upload Windows app.
 * Every /api call carries the PC's device token (Authorization: Bearer …), made once at install by /api/register.
 * The bytes never pass through here on the way up: the PC sends them straight to a Google Drive resumable session.
 */
const VERSION = '2026-12-08.1';

type Json = Record<string, unknown>;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (message: string, status: number) => json({ error: message }, status);

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

function bearer(req: Request): string {
  const t = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!t) throw new HttpError(401, 'This PC is not registered. Open the app and type the PC name.');
  return t;
}
const appVersion = (req: Request) => (req.headers.get('x-app-version') ?? '').slice(0, 40) || null;
async function body(req: Request): Promise<Json> {
  try { return (await req.json()) as Json; } catch { throw new HttpError(400, 'The request body is not JSON.'); }
}
const uuid = (s: string) => { if (!/^[0-9a-f-]{36}$/i.test(s)) throw new HttpError(404, 'Not found.'); return s; };

/** Map database errors raised by filedrop.* to HTTP answers with the message people can act on. */
function dbError(e: unknown): Response {
  const err = e as { code?: string; message?: string };
  if (e instanceof HttpError) return fail(e.message, e.status);
  if (typeof (e as { status?: unknown }).status === 'number') return fail(err.message ?? 'Refused.', (e as { status: number }).status);
  if (err.code === '28000') return fail('This PC is unknown or was removed. Reinstall the app or contact IT.', 401);
  if (err.code === '22023') return fail(err.message ?? 'Invalid request.', 400);
  if (err.code === 'P0002') return fail(err.message ?? 'Not found.', 404);
  if (err.code === '54000') return fail(err.message ?? 'Too many requests.', 429);
  console.error(err);
  return fail(`Server error: ${(err.message ?? 'error').slice(0, 200)}`, 500);
}

const cmp = (a: string, b: string) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};
const contentDisposition = (name: string) =>
  `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

/** Folder argument for filedrop.*: '' = top level, 'auto' = the collection folder from the name, or a folder id. */
function folderArg(v: unknown): string {
  if (v === null || v === undefined || v === '') return '';
  if (v === 'auto') return 'auto';
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, 'Unknown folder.');
  return String(n);
}
const idOf = (s: string) => { const n = Number(s); if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, 'Not found.'); return n; };

const decodeHtml = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/\s+/g, ' ').trim();

/** Title of a web page for a pasted link (the head of the page only, at most 200 KB, 6 s). */
async function linkPreview(target: string): Promise<{ url: string; title: string | null; site: string }> {
  let u: URL;
  try { u = new URL(target.trim()); } catch { throw new HttpError(400, 'Paste a full web address (https://…).'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(400, 'Paste a full web address (https://…).');
  const site = u.hostname.replace(/^www\./, '');
  const res = await fetch(u.toString(), {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; TalaStudioUpload/1.0; +https://upload.talastudio.net)', accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
    redirect: 'follow', signal: AbortSignal.timeout(6000),
  }).catch(() => null);
  if (!res || !res.ok || !/html/i.test(res.headers.get('content-type') ?? '') || !res.body) return { url: u.toString(), title: null, site };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let html = '';
  let got = 0;
  while (got < 200_000) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    html += dec.decode(value, { stream: true });
    if (/<\/head>/i.test(html)) break;
  }
  reader.cancel().catch(() => undefined);
  const meta = (prop: string) =>
    html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']{1,400})`, 'i'))?.[1] ??
    html.match(new RegExp(`<meta[^>]+content=["']([^"']{1,400})["'][^>]*(?:property|name)=["']${prop}["']`, 'i'))?.[1];
  const title = meta('og:title') ?? html.match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1];
  const siteName = meta('og:site_name');
  return { url: u.toString(), title: title ? decodeHtml(title).slice(0, 200) || null : null, site: siteName ? decodeHtml(siteName).slice(0, 80) : site };
}

/** A note's text copy on Drive, TALASTUDIO ASSETS/_UPLOAD/_NOTES/ (a new file every save; never overwritten). */
async function saveNoteCopy(token: string, r: Json, text: string): Promise<void> {
  try {
    const driveId = String(r.drive_id ?? ''), root = String(r.drive_root ?? '');
    if (!driveId || !root) return;
    let parent = root;
    for (const f of ['_UPLOAD', '_NOTES']) parent = await ensureFolder(f, parent, driveId);
    const now = new Date();
    const stamp = now.toISOString().slice(0, 16).replace('T', ' ').replace(':', '');
    const title = String(r.title ?? 'Note');
    const safe = title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 100);
    const f = await createTextFile({
      name: `${safe} ${stamp}.txt`, parentId: parent, text: `${title}\n\n${text}\n\n— ${String(r.by ?? '')}, ${now.toISOString()}\n`,
      description: `Note from the TalaStudio Upload app by ${String(r.by ?? '')}.`,
      appProperties: { ts_source: 'filedrop_note', ts_item: String(r.id) },
    });
    await sql`select filedrop.entry_set_drive(${token}, ${Number(r.id)}, ${f.id}, ${f.webViewLink ?? null})`;
  } catch (e) {
    console.error(`note copy to Drive failed: ${(e as Error).message}`);
  }
}

async function route(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname;
  const m = (re: RegExp) => re.exec(p);
  let r0: RegExpExecArray | null;

  if (p === '/' && req.method === 'GET') return new Response(`TalaStudio upload server ${VERSION}\n`, { headers: { 'content-type': 'text/plain' } });

  // ---- install: register this PC (no login; the person types the PC name) ----
  if (p === '/api/register' && req.method === 'POST') {
    const b = await body(req);
    return json(await one(sql`select filedrop.device_register(${String(b.name ?? '')}, ${String(b.os ?? '').slice(0, 80)}, ${appVersion(req)}) as r`));
  }
  if (p === '/api/me' && req.method === 'GET') return json(await one(sql`select filedrop.me(${bearer(req)}, ${appVersion(req)}) as r`));
  if (p === '/api/rename' && req.method === 'POST') {
    const b = await body(req);
    return json(await one(sql`select filedrop.device_rename(${bearer(req)}, ${String(b.name ?? '')}) as r`));
  }
  if (p === '/api/codes' && req.method === 'GET') return json({ codes: await one(sql`select filedrop.codes(${bearer(req)}) as r`) });

  // ---- shared history (the app polls this every few seconds) ----
  // Over the Supabase REST API when its secret is set (does not count against Hyperdrive), else through Hyperdrive.
  if (p === '/api/feed' && req.method === 'GET') {
    const since = url.searchParams.get('since');
    const s = since && !Number.isNaN(Date.parse(since)) ? new Date(since).toISOString() : null;
    const token = bearer(req);
    let via = 'hyperdrive';
    if (env.SUPABASE_URL && env.SUPABASE_SECRET_KEY) {
      try {
        const r = json(await restFeed(env, token, s));
        r.headers.set('x-feed-via', 'rest');
        return r;
      } catch (e) {
        // Database answers (e.g. 28000 unknown device) go to the app as usual; a REST outage or a wrong key
        // falls back to Hyperdrive so the PCs keep working, and is logged for IT.
        if (typeof (e as { code?: unknown }).code === 'string') throw e; // SQLSTATE; a timeout's DOMException code is a number
        console.error(`feed: REST failed, using Hyperdrive: ${(e as Error).message}`);
        via = 'hyperdrive-fallback';
      }
    }
    const r = json(await one(sql`select filedrop.feed(${token}, ${s}::timestamptz) as r`));
    r.headers.set('x-feed-via', via);
    return r;
  }

  // ---- app 0.2: folders, links, notes, rename / move / hide (everyone may; every change is logged) ----
  if (p === '/api/v2/feed' && req.method === 'GET') {
    const since = url.searchParams.get('since');
    const s = since && !Number.isNaN(Date.parse(since)) ? new Date(since).toISOString() : null;
    const token = bearer(req);
    let via = 'hyperdrive';
    if (env.SUPABASE_URL && env.SUPABASE_SECRET_KEY) {
      try {
        const r = json(await restFeed(env, token, s, 'filedrop_feed2'));
        r.headers.set('x-feed-via', 'rest');
        return r;
      } catch (e) {
        if (typeof (e as { code?: unknown }).code === 'string') throw e;
        console.error(`feed2: REST failed, using Hyperdrive: ${(e as Error).message}`);
        via = 'hyperdrive-fallback';
      }
    }
    const r = json(await one(sql`select filedrop.feed2(${token}, ${s}::timestamptz) as r`));
    r.headers.set('x-feed-via', via);
    return r;
  }
  if (p === '/api/v2/link-preview' && req.method === 'GET') {
    await sql`select filedrop.me(${bearer(req)}, ${appVersion(req)})`;
    return json(await linkPreview(url.searchParams.get('url') ?? ''));
  }
  if (p === '/api/v2/folders' && req.method === 'POST') {
    const b = await body(req);
    return json(await one(sql`select filedrop.folder_create(${bearer(req)}, ${folderArg(b.parent_id)}, ${String(b.name ?? '').slice(0, 200)}) as r`));
  }
  r0 = m(/^\/api\/v2\/folders\/([^/]+)$/);
  if (r0 && req.method === 'POST') {
    const token = bearer(req), id = idOf(r0[1]), b = await body(req);
    if (typeof b.name === 'string') await sql`select filedrop.folder_rename(${token}, ${id}, ${b.name.slice(0, 200)})`;
    if ('parent_id' in b) await sql`select filedrop.folder_move(${token}, ${id}, ${folderArg(b.parent_id)})`;
    if (typeof b.hidden === 'boolean') await sql`select filedrop.folder_hide(${token}, ${id}, ${b.hidden})`;
    return json({ ok: true, id });
  }
  r0 = m(/^\/api\/v2\/entries\/([^/]+)$/);
  if (r0 && req.method === 'POST') {
    const token = bearer(req), id = idOf(r0[1]), b = await body(req);
    if ('name' in b) await sql`select filedrop.entry_rename(${token}, ${id}, ${b.name == null ? '' : String(b.name).slice(0, 250)})`;
    if ('folder_id' in b) await sql`select filedrop.entry_move(${token}, ${id}, ${folderArg(b.folder_id)})`;
    if (typeof b.hidden === 'boolean') await sql`select filedrop.entry_hide(${token}, ${id}, ${b.hidden})`;
    return json({ ok: true, id });
  }
  if (p === '/api/v2/links' && req.method === 'POST') {
    const b = await body(req);
    return json(await one(sql`select filedrop.link_add(${bearer(req)}, ${folderArg(b.folder_id)}, ${String(b.url ?? '').slice(0, 2100)},
      ${String(b.title ?? '').slice(0, 250)}, ${String(b.note ?? '').slice(0, 20000)}) as r`));
  }
  if (p === '/api/v2/notes' && req.method === 'POST') {
    const token = bearer(req), b = await body(req);
    const text = String(b.body ?? '').slice(0, 20000);
    const r = await one<Json>(sql`select filedrop.note_add(${token}, ${folderArg(b.folder_id)}, ${String(b.title ?? '').slice(0, 250)}, ${text}) as r`);
    await saveNoteCopy(token, r, text);
    return json({ id: r.id, title: r.title });
  }
  r0 = m(/^\/api\/v2\/notes\/([^/]+)$/);
  if (r0 && req.method === 'POST') {
    const token = bearer(req), b = await body(req);
    const text = String(b.body ?? '').slice(0, 20000);
    const r = await one<Json>(sql`select filedrop.note_update(${token}, ${idOf(r0[1])}, ${String(b.title ?? '').slice(0, 250)}, ${text}) as r`);
    await saveNoteCopy(token, r, text);
    return json({ id: r.id, title: r.title });
  }

  // ---- uploads ----
  if (p === '/api/uploads' && req.method === 'POST') {
    const token = bearer(req);
    const b = await body(req);
    const size = Number(b.size);
    if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, 'Invalid file size.');
    // apps 0.2+ send folder_id (null = top level, 'auto', or a folder id); 0.1.x send none → the automatic folder
    const folder = 'folder_id' in b ? folderArg(b.folder_id) : 'auto';
    const start = await one<Json>(sql`select filedrop.upload_start2(${token}, ${String(b.name ?? '').slice(0, 255)}, ${size}, ${String(b.sha256 ?? '')},
      ${String(b.mime ?? 'application/octet-stream').slice(0, 120)}, ${String(b.code ?? '')}, ${String(b.kind ?? 'other')}, ${b.note ? String(b.note) : null}, ${folder}) as r`);
    if (start.duplicate) return json(start);
    const id = String(start.version_id);
    try {
      const driveId = String(start.drive_id ?? ''), root = String(start.drive_root ?? '');
      if (!driveId || !root) throw new Error('The Drive upload folder is not configured (upload.drive_id / upload.drive_root).');
      let parent = root;
      for (const f of ['_UPLOAD', String(start.code)]) parent = await ensureFolder(f, parent, driveId);
      const session = await startResumable({
        name: String(start.stored_name), mime: String(b.mime ?? 'application/octet-stream'), size, parentId: parent,
        description: `Sent from the TalaStudio Upload app by ${start.by} (original file: ${String(b.name ?? '').slice(0, 200)}).${b.note ? `\n${String(b.note).slice(0, 500)}` : ''}`,
        appProperties: { ts_source: 'filedrop', ts_version_id: id, ts_item: String(start.code).slice(0, 100) },
      });
      await sql`select filedrop.upload_session(${token}, ${id}::uuid, ${session}, ${driveId})`;
      return json({ version_id: id, version: start.version, item_id: start.item_id, folder_id: start.folder_id, code: start.code, kind: start.kind, stored_name: start.stored_name, session_url: session });
    } catch (e) {
      await sql`select filedrop.upload_fail(${token}, ${id}::uuid, false, ${(e as Error).message.slice(0, 280)})`.catch(() => undefined);
      throw new HttpError(502, `Could not open the upload to Google Drive: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  let r = m(/^\/api\/uploads\/([^/]+)\/(progress|done|fail|resume)$/);
  if (r && req.method === 'POST') {
    const token = bearer(req), id = uuid(r[1]), b = await body(req);
    if (r[2] === 'progress') return json(await one(sql`select filedrop.upload_progress(${token}, ${id}::uuid, ${Math.max(0, Math.floor(Number(b.bytes) || 0))}) as r`));
    if (r[2] === 'resume') {
      const s = await one<Json | null>(sql`select filedrop.upload_resume(${token}, ${id}::uuid) as r`);
      if (!s?.session_url) throw new HttpError(410, 'This upload is no longer active. Send the file again.');
      return json(s);
    }
    if (r[2] === 'fail') {
      await sql`select filedrop.upload_fail(${token}, ${id}::uuid, ${b.cancelled === true}, ${String(b.reason ?? '').slice(0, 280)})`;
      return json({ ok: true });
    }
    // done: check the Drive file really holds the whole upload before telling everyone
    const s = await one<Json | null>(sql`select filedrop.upload_resume(${token}, ${id}::uuid) as r`);
    const fileId = String(b.file_id ?? '');
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(fileId)) throw new HttpError(400, 'Invalid Drive file ID.');
    const f = await getFile(fileId);
    if (s && Number(f.size) !== Number(s.size)) {
      await sql`select filedrop.upload_fail(${token}, ${id}::uuid, false, ${`Drive holds ${f.size} bytes, expected ${s.size}.`})`;
      throw new HttpError(409, 'The file on Drive is incomplete. Send it again.');
    }
    return json(await one(sql`select filedrop.upload_done(${token}, ${id}::uuid, ${f.id}, ${f.webViewLink ?? null}) as r`));
  }
  r = m(/^\/api\/versions\/([^/]+)\/note$/);
  if (r && req.method === 'POST') {
    const b = await body(req);
    await sql`select filedrop.version_note(${bearer(req)}, ${uuid(r[1])}::uuid, ${String(b.note ?? '')})`;
    return json({ ok: true });
  }

  // ---- downloads and previews ----
  r = m(/^\/api\/versions\/([^/]+)\/download$/);
  if (r && req.method === 'GET') {
    const d = await one<{ drive_file_id: string; name: string; mime: string; size: number }>(sql`select filedrop.download(${bearer(req)}, ${uuid(r[1])}::uuid) as r`);
    const g = await fileStream(d.drive_file_id, req.headers.get('range'));
    if (!g.ok && g.status !== 206) throw new HttpError(502, `Google Drive ${g.status}: the file could not be fetched.`);
    const h = new Headers({ 'content-type': d.mime || 'application/octet-stream', 'content-disposition': contentDisposition(d.name), 'cache-control': 'no-store' });
    for (const k of ['content-length', 'content-range', 'accept-ranges']) { const v = g.headers.get(k); if (v) h.set(k, v); }
    return new Response(g.body, { status: g.status, headers: h });
  }
  r = m(/^\/api\/versions\/([^/]+)\/preview$/);
  if (r && req.method === 'GET') {
    const d = await one<{ drive_file_id: string } | null>(sql`select filedrop.preview(${bearer(req)}, ${uuid(r[1])}::uuid) as r`);
    if (!d?.drive_file_id) throw new HttpError(404, 'No preview yet.');
    const t = await thumbnail(d.drive_file_id, Math.min(1600, Math.max(64, Number(url.searchParams.get('s')) || 480)));
    if (!t) return new Response(null, { status: 204, headers: { 'cache-control': 'private, max-age=300' } });
    return new Response(t.body, { headers: { 'content-type': t.headers.get('content-type') ?? 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
  }

  // ---- app updates (Tauri updater) ----
  if (p === '/app/update' && req.method === 'GET') {
    const current = (url.searchParams.get('current') ?? '0.0.0').replace(/^v/, '');
    // the app asks here every hour with its real version; record it (filedrop.devices.app_version was only set at install)
    if (/^\d+\.\d+\.\d+$/.test(current)) await sql`select filedrop.me(${bearer(req)}, ${current})`;
    const latest = await one<Json | null>(sql`select filedrop.release_latest(${bearer(req)}) as r`);
    if (!latest || cmp(String(latest.version), current) <= 0) return new Response(null, { status: 204 });
    return json({
      version: latest.version, notes: latest.notes ?? '', pub_date: latest.pub_date, signature: latest.signature,
      url: `${url.origin}/app/download/${latest.version}`,
    });
  }
  r = m(/^\/app\/download\/(\d+\.\d+\.\d+)$/);
  if (r && req.method === 'GET') {
    const rows = (await sql`select filedrop.release_file(${bearer(req)}, ${r[1]}) as r`) as unknown as { r: Uint8Array | null }[];
    const bytes = rows[0]?.r;
    if (!bytes) throw new HttpError(404, 'This version does not exist.');
    return new Response(bytes, { headers: { 'content-type': 'application/octet-stream', 'content-disposition': contentDisposition(`TalaStudio-Upload_${r[1]}_x64-setup.exe`), 'cache-control': 'no-store' } });
  }
  if (p === '/app/publish' && req.method === 'POST') {
    const claims = await verifyGithubOidc(req.headers.get('authorization'), url.host, env.GITHUB_REPO ?? 'talait/talastudio-upload');
    const form = await req.formData();
    const version = String(form.get('version') ?? '').replace(/^v/, '');
    const file = form.get('installer') as unknown as File | null;
    if (!/^\d+\.\d+\.\d+$/.test(version) || !file) throw new HttpError(400, 'Send version and installer.');
    if (claims.ref.startsWith('refs/tags/') && claims.ref !== `refs/tags/v${version}`) throw new HttpError(403, `Tag ${claims.ref} does not match version ${version}.`);
    const buf = new Uint8Array(await file.arrayBuffer());
    // the server signs (secret UPDATER_SIGNING_KEY); a signature sent by the build is used only when there is no key here
    const key = process.env.UPDATER_SIGNING_KEY;
    const signature = key ? await signInstaller(key, buf, file.name, version) : String(form.get('signature') ?? '');
    if (!signature) throw new HttpError(500, 'UPDATER_SIGNING_KEY is not set on the Worker.');
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((x) => x.toString(16).padStart(2, '0')).join('');
    return json(await one(sql`select filedrop.release_publish(${version}, ${String(form.get('notes') ?? '')}, ${file.name}, ${signature}, ${sha}, ${Buffer.from(buf)}) as r`));
  }

  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(req: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(req.url);
    const store = { env } as Parameters<typeof closeClient>[0];
    // Kept for one retry: the body can only be read once.
    const spare = req.method === 'GET' || req.method === 'HEAD' ? req : req.clone();
    return requestStore.run(store, async () => {
      try {
        try {
          return await route(req, env, url);
        } catch (e) {
          // ts_app shares 10 connections with the workspace and MCP Workers (Hyperdrive talastudio-db-app, limit 8 since
          // 1 Dec 2026). If Postgres still refuses the connection, nothing ran yet: wait a moment and try once more.
          if (!tooManyConnections(e)) throw e;
          console.warn('ts_app connection limit reached, retrying', url.pathname);
          await closeClient(store);
          await new Promise((r) => setTimeout(r, 400 + Math.random() * 600));
          return await route(spare, env, url);
        }
      } catch (e) {
        if (tooManyConnections(e)) return fail('The server is busy right now. Wait a few seconds and try again.', 503);
        return dbError(e);
      } finally {
        ctx.waitUntil(closeClient(store));
      }
    });
  },
};
