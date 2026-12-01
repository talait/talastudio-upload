import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow, LogicalSize } from '@tauri-apps/api/window';
import { open as pickFiles } from '@tauri-apps/plugin-dialog';
import { disable as autostartOff, enable as autostartOn, isEnabled as autostartIsOn } from '@tauri-apps/plugin-autostart';

// ---------- types ----------
type AppState = { registered: boolean; name: string | null; device_id: string | null; version: string; notify: string; paused: boolean; seen: string[] };
type Download = { device_id: string; by: string; at: string };
type Version = {
  id: string; version: number | null; name: string; original_name: string; size: number; mime: string | null; note: string | null;
  status: 'uploading' | 'done' | 'failed' | 'cancelled'; progress: number; fail_reason: string | null; link: string | null;
  device_id: string; by: string; started_at: string; done_at: string | null; downloads: Download[];
};
type Item = { id: number; code: string; kind: string; updated_at: string; versions: Version[] };
type Job = {
  local_id: string; path: string; name: string; size: number; code: string; kind: string; note: string | null;
  state: 'hashing' | 'starting' | 'uploading' | 'done' | 'duplicate' | 'failed' | 'cancelled';
  bytes: number; version_id: string | null; version: number | null; stored_name: string | null; message: string | null; started_ms: number;
};
type FileInfo = { path: string; name: string; size: number; is_file: boolean };

// ---------- state ----------
let state: AppState;
let items: Item[] = [];
const jobs = new Map<string, Job>();
type View = 'recent' | 'others' | 'mine' | 'new';
let view: View = 'recent';
let coll: string | null = null; // collection key from the sidebar
let query = '';
const pref = <T extends string>(k: string, d: T): T => { try { return (localStorage.getItem(k) as T) || d; } catch { return d; } };
const savePref = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage off */ } };
let sort = pref<'newest' | 'name' | 'sender'>('sort', 'newest');
let layout = pref<'list' | 'grid'>('layout', 'list');
let showBackups = false;
const openG = new Set<string>(); // expanded rows (group keys)
const selected = new Set<string>(); // ticked rows (group keys)
let skippedNote = '';
const downloads = new Map<string, { bytes: number; total: number; path?: string; error?: string }>();
const previews = new Map<string, string | null>();
let online = true;
const seen = new Set<string>();
type Drop = { path: string; name: string; size: number; kind: string; label: string };
let dropped: Drop[] = [];
const skipNaming = () => { try { return localStorage.getItem('skipNaming') === '1'; } catch { return false; } };
let mini = false;
let focusVersion: string | null = null;

const app = document.getElementById('app')!;
const veil = document.getElementById('drag-veil')!;

// ---------- helpers ----------
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const mb = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const vnum = (n: number | null | undefined) => `v${String(n ?? 0).padStart(2, '0')}`;
const KIND_LABEL: Record<string, string> = { render: 'render', drawing: 'drawing', model: '3D model', other: 'file' };
const kindLabel = (k: string) => KIND_LABEL[k] ?? 'file';

function kindOf(name: string): string {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'tif', 'tiff', 'bmp', 'exr', 'hdr', 'psd'].includes(ext)) return 'render';
  if (['pdf', 'dwg', 'dxf', 'dwf'].includes(ext)) return 'drawing';
  if (['blend', 'skp', '3dm', 'max', 'fbx', 'obj', 'glb', 'gltf', '3ds', 'c4d', 'stl', 'step', 'stp'].includes(ext)) return 'model';
  return 'other';
}
const isImage = (name: string) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(name);

/**
 * The item a file belongs to is its own name, without the extension and without revision endings, so
 * "DOHEY TALLBOY 4 DRAWERS rev2.blend" and "dohey tallboy 4 drawers (1).blend" are versions of the same item.
 * Matching ignores letter case (the server does that); the first name sent is the one everyone sees.
 */
function itemName(fileName: string): string {
  let n = fileName.replace(/\.[A-Za-z0-9]{1,8}$/, '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  const endings = [
    /[\s\-.]*\(\d+\)$/, // "name (1)"
    /[\s\-.]*-?\s*copy( \(\d+\))?$/i, // "name - Copy"
    /[\s\-.]+(?:v|ver|version|rev|revisi|revision|r)[\s.]*\d+[a-z]?$/i, // "name v2", "name rev 3", "name r2"
    /[\s\-.]+(?:final|fix|fixed)$/i, // "name final"
  ];
  for (let changed = true; changed;) {
    changed = false;
    for (const re of endings) {
      const m = n.replace(re, '').trim();
      if (m && m !== n) { n = m; changed = true; }
    }
  }
  return (n || fileName).slice(0, 80);
}

function when(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const diff = (now.getTime() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** Backup and lock files that tools write next to the real file (owner decision 1 Dec 2026: refused at upload, hidden in the list). */
const isBackupName = (name: string) => /\.(bak|dwl2?|sv\$|ac\$|tmp|blend[12])$/i.test(name) || /^~\$/.test(name);
const extOf = (name: string) => ((name.match(/\.([A-Za-z0-9$]{1,8})$/)?.[1]) ?? '').toUpperCase();
function extClass(ext: string): string {
  if (['DWG', 'DXF', 'DWF'].includes(ext)) return 'cad';
  if (ext === 'PDF') return 'pdf';
  if (['PNG', 'JPG', 'JPEG', 'WEBP', 'TIF', 'TIFF', 'BMP', 'EXR', 'HDR', 'PSD', 'GIF'].includes(ext)) return 'img';
  if (['BLEND', 'SKP', '3DM', 'MAX', 'FBX', 'OBJ', 'GLB', 'GLTF', '3DS', 'C4D', 'STL', 'STEP', 'STP'].includes(ext)) return 'model';
  return 'other';
}
const extBadge = (ext: string) => (ext ? `<span class="ext ${extClass(ext)}">${esc(ext)}</span>` : '');

/** Collections in the sidebar come from the item name: "23.414 SIDE TABLE" → 23.414, "PA-104" → PA. */
const KNOWN_COLLECTIONS: Record<string, string> = { DH: 'Doheny', CA: 'Calabasas', PA: 'Palisades', BW: 'Beechwood', ZA: 'Zuma', SL: 'Silver Lake' };
function collectionOf(code: string): { key: string; label: string } {
  let m = code.match(/^(\d{2}\.\d{3})\b/);
  if (m) return { key: m[1], label: m[1] };
  m = code.match(/^([A-Za-z]{2})[-\s]?\d{3}\b/);
  if (m) { const k = m[1].toUpperCase(); return { key: k, label: KNOWN_COLLECTIONS[k] ? `${k} · ${KNOWN_COLLECTIONS[k]}` : k }; }
  return { key: 'other', label: 'Other' };
}

const ICON = {
  upload: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4M6 10l6-6 6 6M5 20h14"/></svg>',
  down: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v12M6 10l6 6 6-6M5 20h14"/></svg>',
  gear: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  pin: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4h6l-1 6 4 4H6l4-4zM12 14v6"/></svg>',
  chev: '<svg class="icon chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
  photo: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/></svg>',
  file: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/></svg>',
  dots: '<svg class="icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/></svg>',
  clock: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  users: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6"/></svg>',
  send: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/></svg>',
  inbox: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13h5l2 3h4l2-3h5M5 5h14l2 8v6H3v-6z"/></svg>',
  folder: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  list: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></svg>',
  grid: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
  search: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  x: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};

// ---------- per-person status ----------
const me = () => state.device_id ?? '';
const latestDone = (it: Item) => it.versions.find((v) => v.status === 'done');
const uploadingV = (it: Item) => it.versions.find((v) => v.status === 'uploading');
const hasMine = (v: Version) => v.device_id === me() || v.downloads.some((d) => d.device_id === me());

function itemStatus(it: Item): { label: string; cls: string; isNew: boolean; unseen?: boolean } {
  const up = uploadingV(it);
  if (up) return { label: `Uploading ${Math.floor((up.progress / Math.max(1, up.size)) * 100)}%`, cls: 'busy', isNew: false };
  const latest = latestDone(it);
  if (!latest) return { label: 'Failed', cls: 'err', isNew: false };
  if (latest.device_id === me()) return { label: 'Sent by me', cls: 'plain', isNew: false };
  if (latest.downloads.some((d) => d.device_id === me())) return { label: 'Downloaded', cls: 'ok', isNew: false };
  // seen = row opened / opened from a notification: still not downloaded, but no longer counted on the taskbar
  if (seen.has(latest.id)) return { label: 'Not downloaded', cls: 'plain', isNew: true, unseen: false };
  if (it.versions.some((v) => v.status === 'done' && hasMine(v))) return { label: 'New revision', cls: 'rev', isNew: true, unseen: true };
  return { label: 'New', cls: 'new', isNew: true, unseen: true };
}

// ---------- groups: one row per item name, every file type of that name inside ----------
type Group = {
  key: string; code: string; coll: { key: string; label: string }; items: Item[]; latest: Version; at: string;
  status: ReturnType<typeof itemStatus>; exts: string[]; versions: number; mine: boolean;
};
const vAt = (v: Version) => v.done_at ?? v.started_at;
const activeVersions = (it: Item) => it.versions.filter((v) => v.status === 'done' || v.status === 'uploading');
const latestFile = (it: Item) => latestDone(it) ?? uploadingV(it);
const groupKey = (code: string) => code.trim().toLowerCase();

function buildGroups(): { groups: Group[]; hidden: number } {
  const map = new Map<string, Item[]>();
  let hidden = 0;
  for (const it of items) {
    const lf = latestFile(it);
    if (!lf || !activeVersions(it).length) continue;
    if (isBackupName(lf.original_name || lf.name) && !showBackups) { hidden++; continue; }
    const k = groupKey(it.code);
    map.set(k, [...(map.get(k) ?? []), it]);
  }
  const groups: Group[] = [];
  for (const [key, its] of map) {
    const all = its.flatMap(activeVersions);
    const latest = all.reduce((a, b) => (vAt(b) > vAt(a) ? b : a));
    const sts = its.map(itemStatus);
    const unseen = sts.find((x) => x.unseen);
    const status = sts.find((x) => x.cls === 'busy') ?? unseen ?? (sts.some((x) => x.isNew) ? sts.find((x) => x.isNew)! : itemStatus(its.find((i) => i.versions.includes(latest))!));
    const exts = [...new Set(its.map((i) => extOf(latestFile(i)!.original_name || latestFile(i)!.name)).filter(Boolean))];
    groups.push({
      key, code: its[0].code, coll: collectionOf(its[0].code), items: its.sort((a, b) => vAt(latestFile(b)!).localeCompare(vAt(latestFile(a)!))),
      latest, at: vAt(latest), status, exts, versions: all.filter((v) => v.status === 'done').length, mine: all.some((v) => v.device_id === me()),
    });
  }
  return { groups, hidden };
}

function dateBucket(iso: string): string {
  const d = new Date(iso); const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'Earlier this week';
  if (d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear()) return 'Earlier this month';
  return d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
}

// ---------- rendering ----------
function renderWelcome(error = '') {
  app.innerHTML = `<main class="welcome"><form class="card" id="reg" novalidate>
    <img src="/icon.png" alt="" width="44" height="44">
    <h1>Welcome to TalaStudio Upload</h1>
    <p>Type a name for this PC once. It shows in the history every time you send a file, and you can change it any time.</p>
    <label for="pcname" class="small muted">PC name or owner</label>
    <input id="pcname" type="text" maxlength="60" placeholder="Rinto" autocomplete="off" ${error ? 'aria-invalid="true"' : ''} autofocus>
    ${error ? `<p class="field-error" id="regerr">${esc(error)}</p>` : ''}
    <button class="btn btn-accent" type="submit" id="regbtn">Start</button>
  </form></main>`;
  const form = document.getElementById('reg') as HTMLFormElement;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const name = (document.getElementById('pcname') as HTMLInputElement).value.trim();
    if (!name) return renderWelcome('Type a PC name first.');
    const b = document.getElementById('regbtn') as HTMLButtonElement;
    b.disabled = true; b.textContent = 'Registering…'; b.setAttribute('aria-busy', 'true');
    try {
      state = await invoke<AppState>('register', { name });
      await startMain();
    } catch (err) { renderWelcome(String(err)); }
  };
}

function shell() {
  app.innerHTML = `
    <header class="top">
      <div class="brand"><img src="/icon.png" alt=""><span>TalaStudio Upload</span></div>
      <span class="who" id="who"></span>
      <button class="btn btn-ghost btn-sm" id="minibtn" title="Compact mode, always on top">${ICON.pin}<span>Compact</span></button>
      <button class="btn btn-ghost btn-sm" id="setbtn" aria-label="Settings">${ICON.gear}</button>
    </header>
    <div class="offline" id="offline" hidden>Not connected to the server. Uploads and history wait until the internet is back.</div>
    <div class="layout">
      <nav class="side" id="side" aria-label="Files"></nav>
      <main class="main" id="main">
        <div class="drop" id="drop" role="button" tabindex="0">${ICON.upload}<strong>Drop files here</strong><span class="small muted">or click to choose</span></div>
        <div class="mini-sum" id="minisum"></div>
        <div class="toolbar" role="toolbar" aria-label="Find and arrange files">
          <label class="search">${ICON.search}<input type="search" id="q" placeholder="Search files, codes, people" aria-label="Search files"></label>
          <select id="sort" aria-label="Sort files">
            <option value="newest">Newest first</option><option value="name">Name A–Z</option><option value="sender">Sender</option>
          </select>
          <div class="seg" role="group" aria-label="Layout">
            <button class="btn btn-ghost btn-icon" id="lay-list" aria-label="List view" aria-pressed="true">${ICON.list}</button>
            <button class="btn btn-ghost btn-icon" id="lay-grid" aria-label="Grid view" aria-pressed="false">${ICON.grid}</button>
          </div>
          <button class="btn btn-accent btn-sm" id="upbtn">${ICON.upload}<span>Upload</span></button>
        </div>
        <div id="naming"></div>
        <p class="section-title" id="jobs-title" hidden>Sent from this PC</p>
        <div class="jobs" id="jobs"></div>
        <div class="selbar" id="selbar" hidden></div>
        <div class="list-head"><h2 id="list-title">Recent</h2><span class="small muted" id="list-count"></span>
          <button class="btn btn-ghost btn-sm" id="seenall" hidden>Mark all as seen</button></div>
        <div class="items" id="items"></div>
        <p class="small muted skipped" id="skipped" hidden></p>
      </main>
    </div>
    <div class="menu" id="menu" role="menu" hidden></div>
    <dialog id="details"></dialog>
    <dialog id="settings"></dialog>`;
  const drop = document.getElementById('drop') as HTMLElement;
  drop.onclick = choose;
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); } };
  (document.getElementById('upbtn') as HTMLElement).onclick = choose;
  (document.getElementById('setbtn') as HTMLElement).onclick = openSettings;
  (document.getElementById('minibtn') as HTMLElement).onclick = toggleMini;
  const so = document.getElementById('sort') as HTMLSelectElement;
  so.value = sort;
  so.onchange = () => { sort = so.value as typeof sort; savePref('sort', sort); renderItems(); };
  const setLayout = (l: typeof layout) => {
    layout = l; savePref('layout', l);
    document.getElementById('lay-list')!.setAttribute('aria-pressed', String(l === 'list'));
    document.getElementById('lay-grid')!.setAttribute('aria-pressed', String(l === 'grid'));
    renderItems();
  };
  (document.getElementById('lay-list') as HTMLElement).onclick = () => setLayout('list');
  (document.getElementById('lay-grid') as HTMLElement).onclick = () => setLayout('grid');
  document.getElementById('lay-list')!.setAttribute('aria-pressed', String(layout === 'list'));
  document.getElementById('lay-grid')!.setAttribute('aria-pressed', String(layout === 'grid'));
  (document.getElementById('seenall') as HTMLButtonElement).onclick = () => {
    const ids = items.filter((it) => itemStatus(it).unseen).map((it) => latestDone(it)!.id);
    markSeen(ids);
  };
  (document.getElementById('q') as HTMLInputElement).oninput = (e) => { query = (e.target as HTMLInputElement).value.toLowerCase().trim(); renderItems(); };
  const list = document.getElementById('items')!;
  list.addEventListener('click', onItemsClick);
  list.addEventListener('change', onItemsChange);
  list.addEventListener('contextmenu', onItemsContext);
  list.addEventListener('keydown', onItemsKey);
  document.getElementById('side')!.addEventListener('click', onSideClick);
  document.getElementById('selbar')!.addEventListener('click', onSelbarClick);
  document.getElementById('skipped')!.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-showbak]')) { showBackups = !showBackups; renderItems(); }
  });
  document.getElementById('menu')!.addEventListener('click', onMenuClick);
  document.getElementById('details')!.addEventListener('click', onItemsClick);
  document.addEventListener('click', (e) => { if (!(e.target as HTMLElement).closest('#menu, [data-menu]')) closeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
  document.getElementById('main')!.addEventListener('scroll', closeMenu, { passive: true });
  document.getElementById('jobs')!.addEventListener('click', onJobsClick);
  renderWho();
}

function renderWho() {
  const w = document.getElementById('who');
  if (w) w.textContent = `${state.name ?? ''}${state.paused ? ' · notifications paused' : ''}`;
  const off = document.getElementById('offline');
  if (off) off.hidden = online;
}

function jobView(j: Job): string {
  const pct = j.size ? Math.floor((j.bytes / j.size) * 100) : 0;
  const title = j.version ? `${esc(j.code)} · ${kindLabel(j.kind)} · ${vnum(j.version)}` : `${esc(j.code)} · ${kindLabel(j.kind)}`;
  const thumb = isImage(j.name) ? `<img src="${convertFileSrc(j.path)}" alt="">` : j.kind === 'render' ? ICON.photo : ICON.file;
  let line = '';
  let right = '';
  switch (j.state) {
    case 'hashing': line = `<div class="small muted">Checking file… ${pct}%</div><div class="bar"><i style="width:${pct}%"></i></div>`; right = `<button class="btn btn-sm" data-cancel="${j.local_id}">Cancel</button>`; break;
    case 'starting': line = '<div class="small muted">Preparing upload…</div><div class="bar"><i style="width:0"></i></div>'; break;
    case 'uploading':
      line = `<div class="small muted">${mb(j.bytes)} of ${mb(j.size)} · ${pct}%${j.message ? ` · <span class="msg-warn">${esc(j.message)}</span>` : ''}</div><div class="bar"><i style="width:${pct}%"></i></div>`;
      right = `<button class="btn btn-sm" data-cancel="${j.local_id}">Cancel</button>`; break;
    case 'done':
      line = `<div class="small msg-ok">Sent${j.stored_name ? ` as ${esc(j.stored_name)}` : ''}. Every PC can see it now.</div>
        <div class="small" style="margin-top:.35rem;display:flex;gap:.4rem"><input type="text" data-note="${j.version_id}" placeholder="Add a revision note (optional)" maxlength="500" value="${esc(j.note ?? '')}" style="flex:1;min-height:1.85rem;font-size:.85rem"><button class="btn btn-sm" data-savenote="${j.version_id}">Save</button></div>`;
      right = `<button class="btn btn-ghost btn-sm" data-dismiss="${j.local_id}">Close</button>`; break;
    case 'duplicate': line = `<div class="small msg-warn">${esc(j.message)}</div>`; right = `<button class="btn btn-ghost btn-sm" data-dismiss="${j.local_id}">Close</button>`; break;
    case 'failed': line = `<div class="small msg-err">${esc(j.message ?? 'Upload failed.')} Drop the file again to retry.</div>`; right = `<button class="btn btn-ghost btn-sm" data-dismiss="${j.local_id}">Close</button>`; break;
    case 'cancelled': line = '<div class="small muted">Cancelled.</div>'; right = `<button class="btn btn-ghost btn-sm" data-dismiss="${j.local_id}">Close</button>`; break;
  }
  return `<div class="card job" data-job="${j.local_id}"><div class="thumb">${thumb}</div>
    <div class="grow"><div class="item-title ellipsis">${title}</div><div class="small muted ellipsis">${esc(j.name)}</div>${line}</div>${right}</div>`;
}

function renderJobs() {
  const box = document.getElementById('jobs');
  if (!box) return;
  const list = [...jobs.values()].sort((a, b) => b.started_ms - a.started_ms);
  document.getElementById('jobs-title')!.hidden = list.length === 0;
  // keep a note being typed: only replace cards whose state changed
  const typing = document.activeElement instanceof HTMLInputElement && document.activeElement.dataset.note;
  if (typing) {
    for (const j of list) {
      const el = box.querySelector<HTMLElement>(`[data-job="${j.local_id}"]`);
      if (el && j.state !== 'done') el.outerHTML = jobView(j);
    }
    return;
  }
  box.innerHTML = list.map(jobView).join('');
  renderMiniSum();
}

function thumbFor(v: Version | undefined, kind: string): string {
  if (!v || v.status !== 'done') return kind === 'render' ? ICON.photo : ICON.file;
  const p = previews.get(v.id);
  if (p) return `<img src="${p}" alt="">`;
  if (!previews.has(v.id)) {
    previews.set(v.id, null);
    invoke<string | null>('preview', { versionId: v.id }).then((url) => {
      if (url) { previews.set(v.id, url); document.querySelectorAll<HTMLElement>(`[data-thumb="${v.id}"]`).forEach((e) => (e.innerHTML = `<img src="${url}" alt="">`)); }
    }).catch(() => undefined);
  }
  return kind === 'render' ? ICON.photo : ICON.file;
}

function dlView(id: string): string {
  const d = downloads.get(id);
  if (!d) return '';
  if (d.error) return `<span class="small msg-err">${esc(d.error)}</span>`;
  if (d.path) return `<button class="btn btn-sm" data-reveal="${esc(d.path)}">Show in folder</button>`;
  return `<span class="small muted">${d.total ? `${Math.floor((d.bytes / d.total) * 100)}%` : mb(d.bytes)}</span>`;
}

const VIEWS: { id: View; label: string; icon: string }[] = [
  { id: 'recent', label: 'Recent', icon: ICON.clock },
  { id: 'others', label: 'From others', icon: ICON.users },
  { id: 'mine', label: 'Sent by me', icon: ICON.send },
  { id: 'new', label: 'Not downloaded', icon: ICON.inbox },
];
const inView = (g: Group, v: View) =>
  v === 'recent' ? true : v === 'others' ? g.latest.device_id !== me() : v === 'mine' ? g.mine : g.status.isNew;

function renderSide(groups: Group[]) {
  const side = document.getElementById('side');
  if (!side) return;
  const colls = new Map<string, { label: string; n: number; at: string }>();
  for (const g of groups) {
    const c = colls.get(g.coll.key) ?? { label: g.coll.label, n: 0, at: '' };
    c.n++; if (g.at > c.at) c.at = g.at;
    colls.set(g.coll.key, c);
  }
  const ordered = [...colls.entries()].sort((a, b) => (a[0] === 'other' ? 1 : b[0] === 'other' ? -1 : b[1].at.localeCompare(a[1].at)));
  const cnt = (v: View) => groups.filter((g) => inView(g, v)).length;
  side.innerHTML = VIEWS.map((v) => {
    const n = v.id === 'recent' ? 0 : cnt(v.id);
    return `<button class="nav" data-view="${v.id}" aria-current="${view === v.id && !coll ? 'page' : 'false'}">${v.icon}<span class="ellipsis">${v.label}</span>${n && v.id !== 'mine' ? `<span class="count">${n}</span>` : ''}</button>`;
  }).join('') + (ordered.length ? `<p class="side-title">Collections</p>${ordered.map(([k, c]) =>
    `<button class="nav" data-coll="${esc(k)}" aria-current="${coll === k ? 'page' : 'false'}">${ICON.folder}<span class="ellipsis">${esc(c.label)}</span><span class="count">${c.n}</span></button>`).join('')}` : '');
}

function groupDl(g: Group): string {
  const ids = g.items.map(latestDone).filter((v): v is Version => !!v).map((v) => v.id);
  if (!ids.length) return '';
  const ds = ids.map((i) => downloads.get(i)).filter(Boolean) as { bytes: number; total: number; path?: string; error?: string }[];
  if (ds.length) {
    const err = ds.find((d) => d.error);
    if (err) return `<span class="small msg-err ellipsis" title="${esc(err.error)}">Download failed</span>`;
    const done = ds.filter((d) => d.path);
    if (done.length === ds.length) return `<button class="btn btn-sm" data-reveal="${esc(done[0].path)}">Show in folder</button>`;
    const tot = ds.reduce((a, d) => a + d.total, 0), got = ds.reduce((a, d) => a + d.bytes, 0);
    return `<span class="small muted">${tot ? `${Math.floor((got / tot) * 100)}%` : 'Downloading…'}</span>`;
  }
  return `<button class="btn btn-sm" data-dlg="${esc(g.key)}" aria-label="Download ${esc(g.code)}">${ICON.down}<span class="hide-sm">Download</span></button>`;
}

function thumbVersion(g: Group): Version | undefined {
  const done = g.items.map(latestDone).filter((v): v is Version => !!v);
  return done.find((v) => /\.(png|jpe?g|webp|pdf)$/i.test(v.original_name || v.name)) ?? done[0];
}

function metaLine(g: Group): string {
  const l = g.latest;
  return `${esc(l.by)} · ${when(vAt(l))} · ${g.exts.map(extBadge).join('')} ${vnum(l.version)}${l.note ? ` · ${esc(l.note)}` : ''}`;
}

function detailsHtml(g: Group): string {
  return g.items.map((it) => {
    const lf = latestFile(it)!;
    return `<div class="ftype"><div class="ftype-head">${extBadge(extOf(lf.original_name || lf.name))}<span>${esc(kindLabel(it.kind))}</span></div>
      ${activeVersions(it).map((v, i) => {
        const takers = v.downloads.filter((d) => d.device_id !== v.device_id).map((d) => `${esc(d.by)} ${when(d.at)}`).join(', ');
        const status = v.status === 'uploading' ? `<span class="pill busy">${Math.floor((v.progress / Math.max(1, v.size)) * 100)}%</span>` : i > 0 ? '<span class="pill plain">old</span>' : '';
        return `<div class="ver"><span class="num">${vnum(v.version)}</span>
          <div class="grow"><div class="ellipsis">${esc(v.note || v.original_name)} ${status}</div>
          <div class="small muted ellipsis">${esc(v.by)} · ${when(vAt(v))} · ${mb(v.size)}${takers ? ` · downloaded by: ${takers}` : ''}</div></div>
          ${v.status === 'done' ? `${v.link ? `<button class="btn btn-ghost btn-sm" data-link="${esc(v.link)}">Drive</button>` : ''}${downloads.has(v.id) ? dlView(v.id) : `<button class="btn btn-sm" data-dl="${v.id}">Download</button>`}` : ''}
        </div>`;
      }).join('')}</div>`;
  }).join('');
}

let lastGroups: Group[] = [];

function renderItems() {
  const box = document.getElementById('items');
  if (!box) return;
  const { groups, hidden } = buildGroups();
  lastGroups = groups;
  renderSide(groups);
  for (const k of [...selected]) if (!groups.some((g) => g.key === k)) selected.delete(k);
  const unseenCount = items.filter((it) => itemStatus(it).unseen).length;
  (document.getElementById('seenall') as HTMLButtonElement).hidden = unseenCount === 0;
  let rows = groups.filter((g) => (coll ? g.coll.key === coll : inView(g, view)));
  if (query) rows = rows.filter((g) => `${g.code} ${g.coll.label} ${g.exts.join(' ')} ${g.items.flatMap((it) => it.versions.map((v) => `${v.by} ${v.original_name} ${v.note ?? ''}`)).join(' ')}`.toLowerCase().includes(query));
  rows.sort((a, b) => (sort === 'name' ? a.code.localeCompare(b.code) : sort === 'sender' ? a.latest.by.localeCompare(b.latest.by) || b.at.localeCompare(a.at) : b.at.localeCompare(a.at)));
  document.getElementById('list-title')!.textContent = coll ? (groups.find((g) => g.coll.key === coll)?.coll.label ?? 'Collection') : VIEWS.find((v) => v.id === view)!.label;
  document.getElementById('list-count')!.textContent = rows.length ? `${rows.length} item${rows.length === 1 ? '' : 's'}` : '';
  const sk = document.getElementById('skipped')!;
  sk.hidden = !hidden && !showBackups && !skippedNote;
  sk.innerHTML = [skippedNote ? esc(skippedNote) : '', hidden || showBackups ? `${showBackups ? 'Backup files (.bak, .dwl) are shown.' : `${hidden} backup file${hidden === 1 ? '' : 's'} (.bak, .dwl) hidden.`} <button class="link" data-showbak>${showBackups ? 'Hide' : 'Show'}</button>` : ''].filter(Boolean).join(' ');
  renderSelbar();
  box.className = `items ${layout}`;
  if (!rows.length) {
    box.innerHTML = groups.length
      ? `<div class="empty">${query ? `Nothing matches “${esc(query)}”.` : view === 'new' && !coll ? 'Everything is downloaded.' : 'No files here.'}</div>`
      : `<div class="empty first"><div class="drop-hint" data-pick>${ICON.upload}<strong>Send your first file</strong><span class="small muted">Drag renders, drawings or 3D models anywhere into this window, or click here to choose.</span></div></div>`;
    renderMiniSum();
    return;
  }
  const card = (g: Group) => {
    const sel = selected.has(g.key);
    const isOpen = openG.has(g.key);
    const tv = thumbVersion(g);
    const focus = focusVersion && g.items.some((it) => it.versions.some((v) => v.id === focusVersion));
    if (layout === 'grid') {
      return `<div class="tile ${sel ? 'sel' : ''} ${focus ? 'focus' : ''}" data-g="${esc(g.key)}">
        <div class="tile-thumb" data-thumb="${tv?.id ?? ''}" data-details="${esc(g.key)}">${thumbFor(tv, g.items[0].kind)}${g.exts[0] ? `<span class="tile-ext">${esc(g.exts[0])}</span>` : ''}</div>
        <input type="checkbox" class="pick tile-pick" data-sel="${esc(g.key)}" aria-label="Select ${esc(g.code)}" ${sel ? 'checked' : ''}>
        <div class="tile-body" data-details="${esc(g.key)}">
          <div class="item-title ellipsis" title="${esc(g.code)}">${esc(g.code)}</div>
          <div class="small muted ellipsis">${esc(g.latest.by)} · ${when(g.at)}</div>
          <div class="tile-foot">${g.exts.map(extBadge).join('')}<span class="pill ${g.status.cls}">${esc(g.status.label)}</span></div>
        </div>
        <button class="btn btn-ghost btn-icon tile-menu" data-menu="${esc(g.key)}" aria-label="More actions for ${esc(g.code)}" aria-haspopup="menu">${ICON.dots}</button>
      </div>`;
    }
    return `<div class="row-wrap ${isOpen ? 'open' : ''} ${sel ? 'sel' : ''} ${focus ? 'focus' : ''}" data-g="${esc(g.key)}">
      <div class="row" data-open="${esc(g.key)}" tabindex="0" role="button" aria-expanded="${isOpen}">
        <input type="checkbox" class="pick" data-sel="${esc(g.key)}" aria-label="Select ${esc(g.code)}" ${sel ? 'checked' : ''}>
        <div class="thumb" data-thumb="${tv?.id ?? ''}">${thumbFor(tv, g.items[0].kind)}</div>
        <div class="grow">
          <div class="item-title ellipsis">${esc(g.code)}${g.versions > 1 ? ` <span class="v">${g.versions} versions</span>` : ''}</div>
          <div class="small muted ellipsis meta">${metaLine(g)}</div>
        </div>
        <span class="pill ${g.status.cls}">${esc(g.status.label)}</span>
        ${groupDl(g)}
        <button class="btn btn-ghost btn-icon" data-menu="${esc(g.key)}" aria-label="More actions for ${esc(g.code)}" aria-haspopup="menu">${ICON.dots}</button>
      </div>
      ${isOpen ? `<div class="versions">${detailsHtml(g)}</div>` : ''}
    </div>`;
  };
  let html = '';
  let bucket = '';
  for (const g of rows) {
    if (sort === 'newest') {
      const b = dateBucket(g.at);
      if (b !== bucket) { html += `${bucket ? '</div>' : ''}<h3 class="bucket">${esc(b)}</h3><div class="bucket-body">`; bucket = b; }
    }
    html += card(g);
  }
  if (sort === 'newest' && bucket) html += '</div>';
  else if (sort !== 'newest') html = `<div class="bucket-body">${html}</div>`;
  box.innerHTML = html;
  renderMiniSum();
}

function renderSelbar() {
  const bar = document.getElementById('selbar');
  if (!bar) return;
  bar.hidden = selected.size === 0;
  if (!selected.size) { bar.innerHTML = ''; return; }
  bar.innerHTML = `<span><b>${selected.size}</b> selected</span>
    <button class="btn btn-sm" data-act="dl-sel">${ICON.down}Download</button>
    <button class="btn btn-ghost btn-sm" data-act="seen-sel">Mark as seen</button>
    <button class="btn btn-ghost btn-icon" data-act="clear-sel" aria-label="Clear selection">${ICON.x}</button>`;
}

function alertInline(msg: string) {
  const off = document.getElementById('offline');
  if (!off) return;
  off.textContent = msg;
  off.hidden = false;
  setTimeout(() => { off.hidden = online; off.textContent = 'Not connected to the server. Uploads and history wait until the internet is back.'; }, 6000);
}

function renderMiniSum() {
  const el = document.getElementById('minisum');
  if (!el) return;
  const active = [...jobs.values()].filter((j) => ['hashing', 'starting', 'uploading'].includes(j.state)).length;
  const fresh = items.filter((it) => itemStatus(it).unseen).length;
  el.textContent = [active ? `${active} uploading` : 'No uploads running', fresh ? `${fresh} new` : ''].filter(Boolean).join(' · ');
}

// ---------- actions ----------
async function choose() {
  const r = await pickFiles({ multiple: true, directory: false, title: 'Choose files to send' });
  if (!r) return;
  await addFiles(Array.isArray(r) ? r : [r]);
}

async function addFiles(paths: string[]) {
  const infos = await invoke<FileInfo[]>('file_info', { paths });
  const real = infos.filter((f) => f.is_file && f.size > 0);
  // backup and lock files are not sent (owner decision 1 Dec 2026)
  const backups = real.filter((f) => isBackupName(f.name));
  skippedNote = backups.length ? `Not sent: ${backups.slice(0, 3).map((f) => f.name).join(', ')}${backups.length > 3 ? ` and ${backups.length - 3} more` : ''} (backup files).` : '';
  renderItems();
  const files = real.filter((f) => !isBackupName(f.name))
    .map((f) => ({ path: f.path, name: f.name, size: f.size, kind: kindOf(f.name), label: itemName(f.name) }));
  if (!files.length) return;
  if (skipNaming()) { for (const f of files) void send(f.path, f.label, f.kind, null); return; }
  // name step: the file's own name is filled in; Enter keeps it, or type a new one (owner request 23 Nov 2026)
  dropped.push(...files.filter((f) => !dropped.some((d) => d.path === f.path)));
  if (mini) await toggleMini();
  renderNaming();
}

function renderNaming() {
  const box = document.getElementById('naming');
  if (!box) return;
  if (!dropped.length) { box.innerHTML = ''; return; }
  const known = [...new Set(items.map((i) => i.code))].slice(0, 300);
  box.innerHTML = `<form class="card naming" id="namingform" novalidate>
    <div class="naming-head">
      <h3>Send ${dropped.length === 1 ? 'this file' : `${dropped.length} files`}</h3>
      <span class="small muted">Keep the file name, or type a new one. A name that already exists becomes its next version.</span>
    </div>
    <datalist id="known-names">${known.map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>
    ${dropped.map((f, i) => `<div class="naming-row">
      <div class="thumb">${isImage(f.name) ? `<img src="${convertFileSrc(f.path)}" alt="">` : f.kind === 'render' ? ICON.photo : ICON.file}</div>
      <div class="grow">
        <label class="small muted ellipsis" for="nm${i}">${esc(f.name)} · ${mb(f.size)}</label>
        <div class="naming-input"><input type="text" id="nm${i}" data-i="${i}" list="known-names" maxlength="80" value="${esc(f.label)}" autocomplete="off">
          <button class="btn btn-ghost btn-sm" type="button" data-orig="${i}" title="Use the original file name">Original</button>
          <button class="btn btn-ghost btn-sm" type="button" data-drop="${i}" aria-label="Remove ${esc(f.name)}">✕</button></div>
        <p class="field-error" id="nmerr${i}" hidden>Type a name.</p>
      </div>
    </div>`).join('')}
    <input type="text" id="nmnote" placeholder="Revision note for ${dropped.length === 1 ? 'this file' : 'these files'} (optional)" maxlength="500">
    <div class="naming-actions">
      <button class="btn btn-accent" type="submit">Send</button>
      <button class="btn btn-ghost" type="button" id="nmcancel">Cancel</button>
      <label class="small muted opt"><input type="checkbox" id="nmskip"> Always keep the file name and send right away</label>
    </div>
  </form>`;
  const first = document.getElementById('nm0') as HTMLInputElement | null;
  first?.focus(); first?.select();
  box.querySelectorAll<HTMLInputElement>('input[data-i]').forEach((inp) => (inp.oninput = () => {
    dropped[Number(inp.dataset.i)].label = inp.value;
    inp.removeAttribute('aria-invalid'); document.getElementById(`nmerr${inp.dataset.i}`)!.hidden = true;
  }));
  box.querySelectorAll<HTMLButtonElement>('[data-orig]').forEach((b) => (b.onclick = () => {
    const i = Number(b.dataset.orig); const f = dropped[i];
    f.label = f.name.replace(/\.[A-Za-z0-9]{1,8}$/, '');
    const inp = document.getElementById(`nm${i}`) as HTMLInputElement; inp.value = f.label; inp.focus();
  }));
  box.querySelectorAll<HTMLButtonElement>('[data-drop]').forEach((b) => (b.onclick = () => { dropped.splice(Number(b.dataset.drop), 1); renderNaming(); }));
  document.getElementById('nmcancel')!.onclick = () => { dropped = []; renderNaming(); };
  (document.getElementById('namingform') as HTMLFormElement).onsubmit = (e) => {
    e.preventDefault();
    let bad = false;
    dropped.forEach((f, i) => {
      if (!f.label.trim()) { bad = true; const inp = document.getElementById(`nm${i}`)!; inp.setAttribute('aria-invalid', 'true'); document.getElementById(`nmerr${i}`)!.hidden = false; }
    });
    if (bad) return;
    if ((document.getElementById('nmskip') as HTMLInputElement).checked) { try { localStorage.setItem('skipNaming', '1'); } catch { /* storage off */ } }
    const note = (document.getElementById('nmnote') as HTMLInputElement).value;
    const go = dropped.splice(0);
    renderNaming();
    for (const f of go) void send(f.path, f.label.trim(), f.kind, note || null);
  };
}

async function send(path: string, code: string, kind: string, note: string | null) {
  try {
    const j = await invoke<Job>('start_upload', { path, code, kind, note: note || null });
    jobs.set(j.local_id, j);
    renderJobs();
  } catch (e) {
    const id = `x${Date.now()}`;
    jobs.set(id, { local_id: id, path, name: path.split(/[\\/]/).pop() ?? path, size: 0, code, kind, note, state: 'failed', bytes: 0, version_id: null, version: null, stored_name: null, message: String(e), started_ms: Date.now() });
    renderJobs();
  }
}

function markSeen(ids: string[]) {
  const fresh = ids.filter((i) => !seen.has(i));
  for (const i of fresh) seen.add(i);
  renderItems();
  if (fresh.length) void invoke('mark_seen', { ids: fresh }).catch(() => undefined);
}

async function download(id: string) {
  seen.add(id);
  downloads.set(id, { bytes: 0, total: 0 });
  renderItems();
  try {
    const path = await invoke<string>('download', { versionId: id });
    downloads.set(id, { bytes: 0, total: 0, path });
  } catch (e) {
    downloads.set(id, { bytes: 0, total: 0, error: String(e) });
  }
  renderItems();
}

const groupBy = (key: string) => lastGroups.find((g) => g.key === key);

function downloadGroup(g: Group) {
  for (const v of g.items.map(latestDone)) if (v && !downloads.get(v.id)?.path) void download(v.id);
}

function toggleOpen(key: string) {
  if (openG.has(key)) openG.delete(key);
  else {
    openG.add(key);
    const ids = (groupBy(key)?.items ?? []).map(latestDone).filter((v): v is Version => !!v && !seen.has(v.id)).map((v) => v.id);
    if (ids.length) { markSeen(ids); return; }
  }
  renderItems();
}

function openDetails(key: string) {
  const g = groupBy(key);
  if (!g) return;
  const dlg = document.getElementById('details') as HTMLDialogElement;
  dlg.innerHTML = `<div class="dlg"><div class="dlg-head"><div class="grow"><h2 class="ellipsis">${esc(g.code)}</h2>
    <span class="small muted">${esc(g.coll.label)} · ${g.versions} version${g.versions === 1 ? '' : 's'}</span></div>
    <button class="btn btn-ghost btn-icon" data-close aria-label="Close">${ICON.x}</button></div>
    <div class="versions">${detailsHtml(g)}</div></div>`;
  dlg.showModal();
  (dlg.querySelector('[data-close]') as HTMLElement).onclick = () => dlg.close();
  const ids = g.items.map(latestDone).filter((v): v is Version => !!v && !seen.has(v.id)).map((v) => v.id);
  if (ids.length) markSeen(ids);
}

function onItemsClick(e: Event) {
  const t = e.target as HTMLElement;
  if (t.closest('[data-pick]')) { void choose(); return; }
  if (t.closest('input.pick')) { e.stopPropagation(); return; }
  const mn = t.closest<HTMLElement>('[data-menu]');
  if (mn) { e.stopPropagation(); const r = mn.getBoundingClientRect(); openMenu(mn.dataset.menu!, r.right, r.bottom, mn); return; }
  const dlg = t.closest<HTMLElement>('[data-dlg]');
  if (dlg) { e.stopPropagation(); const g = groupBy(dlg.dataset.dlg!); if (g) downloadGroup(g); return; }
  const dl = t.closest<HTMLElement>('[data-dl]');
  if (dl) { e.stopPropagation(); void download(dl.dataset.dl!); return; }
  const rv = t.closest<HTMLElement>('[data-reveal]');
  if (rv) { e.stopPropagation(); invoke('reveal', { path: rv.dataset.reveal! }).catch((err) => alertInline(String(err))); return; }
  const ln = t.closest<HTMLElement>('[data-link]');
  if (ln) { e.stopPropagation(); invoke('open_link', { url: ln.dataset.link! }).catch((err) => alertInline(String(err))); return; }
  const dt = t.closest<HTMLElement>('[data-details]');
  if (dt) { openDetails(dt.dataset.details!); return; }
  const op = t.closest<HTMLElement>('[data-open]');
  if (op) toggleOpen(op.dataset.open!);
}

function onItemsChange(e: Event) {
  const cb = (e.target as HTMLElement).closest<HTMLInputElement>('input.pick');
  if (!cb) return;
  if (cb.checked) selected.add(cb.dataset.sel!); else selected.delete(cb.dataset.sel!);
  cb.closest('.row-wrap, .tile')?.classList.toggle('sel', cb.checked);
  renderSelbar();
}

function onItemsContext(e: MouseEvent) {
  const host = (e.target as HTMLElement).closest<HTMLElement>('[data-g]');
  if (!host) return;
  e.preventDefault();
  openMenu(host.dataset.g!, e.clientX, e.clientY, null);
}

function onItemsKey(e: KeyboardEvent) {
  const row = (e.target as HTMLElement).closest<HTMLElement>('.row[data-open]');
  if (!row || e.target !== row) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleOpen(row.dataset.open!); return; }
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const r = row.getBoundingClientRect(); openMenu(row.dataset.open!, r.left + 40, r.bottom, row); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const all = [...document.querySelectorAll<HTMLElement>('#items .row[data-open]')];
    all[Math.max(0, Math.min(all.length - 1, all.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  }
}

function onSideClick(e: Event) {
  const b = (e.target as HTMLElement).closest<HTMLElement>('.nav');
  if (!b) return;
  if (b.dataset.view) { view = b.dataset.view as View; coll = null; }
  else if (b.dataset.coll) { coll = b.dataset.coll; }
  selected.clear();
  renderItems();
  document.getElementById('main')!.scrollTop = 0;
}

function onSelbarClick(e: Event) {
  const a = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
  if (!a) return;
  const gs = [...selected].map(groupBy).filter((g): g is Group => !!g);
  if (a === 'dl-sel') gs.forEach(downloadGroup);
  if (a === 'seen-sel') markSeen(gs.flatMap((g) => g.items.map(latestDone)).filter((v): v is Version => !!v).map((v) => v.id));
  if (a === 'clear-sel' || a === 'seen-sel' || a === 'dl-sel') { selected.clear(); renderItems(); }
}

// ---------- row menu (⋮ button and right click) ----------
let menuKey: string | null = null;
let menuReturn: HTMLElement | null = null;
function openMenu(key: string, x: number, y: number, from: HTMLElement | null) {
  const g = groupBy(key);
  const m = document.getElementById('menu');
  if (!g || !m) return;
  menuKey = key; menuReturn = from;
  const latest = g.items.map(latestDone).find((v): v is Version => !!v);
  const path = g.items.map(latestDone).map((v) => v && downloads.get(v.id)?.path).find(Boolean);
  const unseen = g.items.some((it) => itemStatus(it).unseen);
  const entries: [string, string][] = [
    ['download', g.items.length > 1 ? `Download all ${g.items.length} files` : 'Download'],
    ['details', 'Versions and details'],
    ...(latest?.link ? [['drive', 'Open in Google Drive'] as [string, string]] : []),
    ...(path ? [['folder', 'Show in folder'] as [string, string]] : []),
    ['copy', 'Copy name'],
    ...(unseen ? [['seen', 'Mark as seen'] as [string, string]] : []),
    ['select', selected.has(key) ? 'Unselect' : 'Select'],
  ];
  m.innerHTML = entries.map(([a, l]) => `<button role="menuitem" data-mact="${a}">${esc(l)}</button>`).join('');
  m.hidden = false;
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(x - (from ? w : 0), window.innerWidth - w - 8))}px`;
  m.style.top = `${Math.max(8, Math.min(y + 4, window.innerHeight - h - 8))}px`;
  (m.querySelector('button') as HTMLElement | null)?.focus();
  m.onkeydown = (e) => {
    const bs = [...m.querySelectorAll<HTMLElement>('button')];
    const i = bs.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); bs[(i + 1) % bs.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); bs[(i - 1 + bs.length) % bs.length].focus(); }
    if (e.key === 'Tab') closeMenu();
  };
}
function closeMenu() {
  const m = document.getElementById('menu');
  if (!m || m.hidden) return;
  m.hidden = true; menuKey = null;
  menuReturn?.focus(); menuReturn = null;
}
async function onMenuClick(e: Event) {
  const a = (e.target as HTMLElement).closest<HTMLElement>('[data-mact]')?.dataset.mact;
  const g = menuKey ? groupBy(menuKey) : undefined;
  closeMenu();
  if (!a || !g) return;
  const latest = g.items.map(latestDone).find((v): v is Version => !!v);
  if (a === 'download') downloadGroup(g);
  if (a === 'details') openDetails(g.key);
  if (a === 'drive' && latest?.link) invoke('open_link', { url: latest.link }).catch((err) => alertInline(String(err)));
  if (a === 'folder') { const p = g.items.map(latestDone).map((v) => v && downloads.get(v.id)?.path).find(Boolean); if (p) invoke('reveal', { path: p }).catch((err) => alertInline(String(err))); }
  if (a === 'copy') { try { await navigator.clipboard.writeText(g.code); alertInline(`Copied “${g.code}”.`); } catch { alertInline('Could not copy the name.'); } }
  if (a === 'seen') markSeen(g.items.map(latestDone).filter((v): v is Version => !!v).map((v) => v.id));
  if (a === 'select') { if (selected.has(g.key)) selected.delete(g.key); else selected.add(g.key); renderItems(); }
}

async function onJobsClick(e: Event) {
  const t = e.target as HTMLElement;
  const c = t.closest<HTMLElement>('[data-cancel]');
  if (c) { await invoke('cancel_upload', { localId: c.dataset.cancel }); return; }
  const d = t.closest<HTMLElement>('[data-dismiss]');
  if (d) { jobs.delete(d.dataset.dismiss!); await invoke('dismiss_upload', { localId: d.dataset.dismiss }).catch(() => undefined); renderJobs(); return; }
  const s = t.closest<HTMLButtonElement>('[data-savenote]');
  if (s) {
    const id = s.dataset.savenote!;
    const input = document.querySelector<HTMLInputElement>(`[data-note="${id}"]`);
    s.disabled = true; s.textContent = 'Saving…';
    try {
      await invoke('set_note', { versionId: id, note: input?.value ?? '' });
      for (const j of jobs.values()) if (j.version_id === id) j.note = input?.value ?? '';
      s.textContent = 'Saved';
    } catch (err) { s.textContent = 'Failed, try again'; s.title = String(err); }
    s.disabled = false;
  }
}

let fullSize: { w: number; h: number } | null = null;
async function toggleMini() {
  mini = !mini;
  document.body.classList.toggle('mini', mini);
  const w = getCurrentWindow();
  if (mini) {
    // remember the size the person chose, to come back to it
    const scale = await w.scaleFactor();
    const s = (await w.innerSize()).toLogical(scale);
    fullSize = { w: Math.round(s.width), h: Math.round(s.height) };
    if (await w.isMaximized()) await w.unmaximize();
  }
  await w.setAlwaysOnTop(mini);
  await w.setSize(mini ? new LogicalSize(380, 250) : new LogicalSize(fullSize?.w ?? 1040, fullSize?.h ?? 760));
  const b = document.getElementById('minibtn')!;
  b.innerHTML = mini ? `${ICON.pin}<span>Full size</span>` : `${ICON.pin}<span>Compact</span>`;
}

async function openSettings() {
  const dlg = document.getElementById('settings') as HTMLDialogElement;
  const auto = await autostartIsOn().catch(() => false);
  dlg.innerHTML = `<form class="dlg" method="dialog" id="setform">
    <h2>Settings</h2>
    <fieldset><legend>PC name</legend>
      <div class="row"><input type="text" id="newname" maxlength="60" value="${esc(state.name ?? '')}"><button class="btn" type="button" id="renamebtn">Save</button></div>
      <p class="field-error" id="renameerr" hidden></p>
      <span class="small muted">This name shows in the history on every PC, including for earlier uploads.</span>
    </fieldset>
    <fieldset><legend>Windows notifications</legend>
      ${[['all', 'Every upload from others'], ['downloaded', 'Only new versions of files I downloaded'], ['off', 'Off']].map(([v, l]) =>
        `<label class="opt"><input type="radio" name="notify" value="${v}" ${state.notify === v ? 'checked' : ''}> ${l}</label>`).join('')}
    </fieldset>
    <fieldset><legend>Naming</legend>
      <label class="opt"><input type="checkbox" id="skipnaming" ${skipNaming() ? 'checked' : ''}> Always keep the file name and send right away (skip the name step)</label>
    </fieldset>
    <fieldset><legend>When Windows starts</legend>
      <label class="opt"><input type="checkbox" id="autostart" ${auto ? 'checked' : ''}> Open TalaStudio Upload automatically</label>
    </fieldset>
    <footer><span class="small muted">Version ${esc(state.version)} · <button class="btn btn-ghost btn-sm" type="button" id="updbtn">Check for updates</button></span>
      <button class="btn btn-accent" value="close">Done</button></footer>
  </form>`;
  dlg.showModal();
  document.getElementById('renamebtn')!.onclick = async () => {
    const b = document.getElementById('renamebtn') as HTMLButtonElement;
    const err = document.getElementById('renameerr')!;
    b.disabled = true; b.textContent = 'Saving…';
    try { state = await invoke<AppState>('rename', { name: (document.getElementById('newname') as HTMLInputElement).value }); b.textContent = 'Saved'; err.hidden = true; renderWho(); }
    catch (e) { err.hidden = false; err.textContent = String(e); b.textContent = 'Save'; }
    b.disabled = false;
  };
  dlg.querySelectorAll<HTMLInputElement>('input[name="notify"]').forEach((r) => (r.onchange = async () => { state = await invoke<AppState>('set_notify', { mode: r.value }); }));
  (document.getElementById('skipnaming') as HTMLInputElement).onchange = (e) => {
    try { localStorage.setItem('skipNaming', (e.target as HTMLInputElement).checked ? '1' : '0'); } catch { /* storage off */ }
  };
  (document.getElementById('autostart') as HTMLInputElement).onchange = async (e) => {
    const on = (e.target as HTMLInputElement).checked;
    await (on ? autostartOn() : autostartOff()).catch(() => undefined);
  };
  document.getElementById('updbtn')!.onclick = async () => {
    const b = document.getElementById('updbtn') as HTMLButtonElement;
    b.disabled = true; b.textContent = 'Checking…';
    try {
      const v = await invoke<string | null>('check_update');
      b.textContent = v ? `Installing ${v}…` : 'Up to date';
    } catch (e) { b.textContent = 'Check failed'; b.title = String(e); }
    b.disabled = false;
  };
}

// ---------- start ----------
async function startMain() {
  shell();
  items = await invoke<Item[]>('items');
  for (const j of await invoke<Job[]>('upload_list')) jobs.set(j.local_id, j);
  renderItems();
  renderJobs();
}

async function main() {
  state = await invoke<AppState>('get_state');
  for (const id of state.seen ?? []) seen.add(id);

  await listen<Item[]>('items', (e) => { items = e.payload; renderItems(); });
  await listen<Job>('upload', (e) => { jobs.set(e.payload.local_id, e.payload); renderJobs(); });
  await listen<{ version_id: string; bytes: number; total: number; path?: string }>('download', (e) => {
    const d = downloads.get(e.payload.version_id);
    if (d && !d.path) { d.bytes = e.payload.bytes; d.total = e.payload.total; renderItems(); }
  });
  await listen<boolean>('online', (e) => { online = e.payload; renderWho(); });
  await listen<string[]>('files-dropped', (e) => { if (state.registered) void addFiles(e.payload); });
  await listen('pick-files', () => { if (state.registered) void choose(); });
  await listen('settings-changed', async () => { state = await invoke<AppState>('get_state'); renderWho(); });
  await listen<string>('focus-version', (e) => {
    focusVersion = e.payload;
    seen.add(e.payload);
    const it = items.find((i) => i.versions.some((v) => v.id === e.payload));
    if (it) {
      const k = groupKey(it.code);
      openG.add(k); view = 'recent'; coll = null; query = '';
      const q = document.getElementById('q') as HTMLInputElement | null; if (q) q.value = '';
      if (layout === 'grid') { renderItems(); openDetails(k); } else { renderItems(); document.querySelector(`[data-g="${CSS.escape(k)}"]`)?.scrollIntoView({ block: 'center' }); }
    }
    setTimeout(() => { focusVersion = null; renderItems(); }, 4000);
  });

  await getCurrentWebview().onDragDropEvent((e) => {
    if (!state.registered) return;
    if (e.payload.type === 'enter' || e.payload.type === 'over') veil.hidden = false;
    else if (e.payload.type === 'leave') veil.hidden = true;
    else if (e.payload.type === 'drop') { veil.hidden = true; void addFiles(e.payload.paths); }
  });

  setInterval(() => { if (state.registered) renderItems(); }, 60_000); // keep "5 min ago" fresh

  if (state.registered) await startMain();
  else renderWelcome();
}

void main();
