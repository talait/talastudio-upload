import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow, LogicalSize } from '@tauri-apps/api/window';
import { open as pickFiles } from '@tauri-apps/plugin-dialog';
import { disable as autostartOff, enable as autostartOn, isEnabled as autostartIsOn } from '@tauri-apps/plugin-autostart';

/*
 * TalaStudio Upload 0.2: a shared file manager (owner decision 8 Dec 2026).
 * Folders everyone can make, rename, move and hide; files, links and notes inside them. No version numbers and no
 * naming step: a file sent again with the same name into the same folder simply replaces what people see, and the
 * older copies stay under "Earlier copies". Nothing is ever deleted: "Hide" can always be undone from Hidden.
 */

// ---------- types ----------
type AppState = { registered: boolean; name: string | null; device_id: string | null; version: string; notify: string; paused: boolean; seen: string[] };
type Download = { device_id: string; by: string; at: string };
type Version = {
  id: string; version: number | null; name: string; original_name: string; size: number; mime: string | null; note: string | null;
  status: 'uploading' | 'done' | 'failed' | 'cancelled'; progress: number; fail_reason: string | null; link: string | null;
  device_id: string; by: string; started_at: string; done_at: string | null; downloads: Download[];
};
type Activity = { action: string; by: string | null; at: string; detail: Record<string, unknown> | null };
type Entry = {
  id: number; folder_id: number | null; type: 'file' | 'link' | 'note'; code: string; kind: string; ext: string | null; name: string;
  custom_name: string | null; url: string | null; body: string | null; drive_link: string | null;
  hidden: boolean; hidden_at: string | null; hidden_by: string | null; by: string | null; by_id: string | null;
  created_at: string; updated_at: string; versions: Version[]; activity: Activity[];
};
type Folder = {
  id: number; parent_id: number | null; name: string; auto: boolean; hidden: boolean; hidden_at: string | null; hidden_by: string | null;
  by: string | null; created_at: string; updated_at: string;
};
type Job = {
  local_id: string; path: string; name: string; size: number; code: string; kind: string; note: string | null;
  state: 'hashing' | 'starting' | 'uploading' | 'done' | 'duplicate' | 'failed' | 'cancelled';
  bytes: number; version_id: string | null; version: number | null; stored_name: string | null; message: string | null; started_ms: number;
};
type FileInfo = { path: string; name: string; size: number; is_file: boolean };
type QuickView = 'recent' | 'others' | 'mine' | 'new' | 'links' | 'hidden';
type Loc = { kind: 'view'; id: QuickView } | { kind: 'folder'; id: number | null };
/** Upload target: '' = top level, 'auto' = the collection folder from the file name, or a folder id. */
type Target = '' | 'auto' | number;

// ---------- state ----------
let state: AppState;
let entries: Entry[] = [];
let folders: Folder[] = [];
let fById = new Map<number, Folder>();
const jobs = new Map<string, Job>();
let loc: Loc = { kind: 'view', id: 'recent' };
let query = '';
const pref = <T extends string>(k: string, d: T): T => { try { return (localStorage.getItem(k) as T) || d; } catch { return d; } };
const savePref = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage off */ } };
let sort = pref<'newest' | 'name' | 'type'>('sort2', 'newest');
let layout = pref<'list' | 'grid'>('layout', 'list');
let showBackups = false;
const openF = new Set<number>(); // expanded folders in the sidebar
const selected = new Set<string>(); // ticked rows: 'e12' (entry) or 'f3' (folder)
let current: string | null = null; // row shown in the details pane
let editingNote = false;
let skippedNote = '';
const downloads = new Map<string, { bytes: number; total: number; path?: string; error?: string }>();
const previews = new Map<string, string | null>();
let online = true;
const seen = new Set<string>();
let mini = false;
let focusKey: string | null = null;

const app = document.getElementById('app')!;
const veil = document.getElementById('drag-veil')!;

// ---------- helpers ----------
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const mb = (b: number) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const api = <T = Record<string, unknown>>(method: 'GET' | 'POST', path: string, body?: unknown) => invoke<T>('api', { method, path, body: body ?? null });

function kindOf(name: string): string {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'tif', 'tiff', 'bmp', 'exr', 'hdr', 'psd'].includes(ext)) return 'render';
  if (['pdf', 'dwg', 'dxf', 'dwf'].includes(ext)) return 'drawing';
  if (['blend', 'skp', '3dm', 'max', 'fbx', 'obj', 'glb', 'gltf', '3ds', 'c4d', 'stl', 'step', 'stp'].includes(ext)) return 'model';
  return 'other';
}
const isImage = (name: string) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(name);

/**
 * The "same file" key: the file name without the extension and without revision endings, so "DOHENY TALLBOY rev2.dwg"
 * sent into the folder that holds "DOHENY TALLBOY.dwg" replaces it (the older copy is kept under Earlier copies).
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

const hm = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function when(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const diff = (now.getTime() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (d.toDateString() === now.toDateString()) return `Today ${hm(d)}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${hm(d)}`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}
const longDate = (iso: string) => { const d = new Date(iso); return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}, ${hm(d)}`; };

/** Backup and lock files that tools write next to the real file (owner decision 1 Dec 2026: refused at upload, hidden in the list). */
const isBackupName = (name: string) => /\.(bak|dwl2?|sv\$|ac\$|tmp|blend[12])$/i.test(name) || /^~\$/.test(name);
function extClass(ext: string): string {
  if (['DWG', 'DXF', 'DWF'].includes(ext)) return 'cad';
  if (ext === 'PDF') return 'pdf';
  if (['PNG', 'JPG', 'JPEG', 'WEBP', 'TIF', 'TIFF', 'BMP', 'EXR', 'HDR', 'PSD', 'GIF'].includes(ext)) return 'img';
  if (['BLEND', 'SKP', '3DM', 'MAX', 'FBX', 'OBJ', 'GLB', 'GLTF', '3DS', 'C4D', 'STL', 'STEP', 'STP'].includes(ext)) return 'model';
  return 'other';
}
const extBadge = (ext: string) => (ext ? `<span class="ext ${extClass(ext)}">${esc(ext)}</span>` : '');

function typeLabel(e: Entry): string {
  if (e.type === 'link') return 'Link';
  if (e.type === 'note') return 'Note';
  const x = (e.ext ?? '').toUpperCase();
  const named: Record<string, string> = {
    DWG: 'AutoCAD drawing', DXF: 'CAD drawing', DWF: 'CAD drawing', PDF: 'PDF', BLEND: 'Blender model', SKP: 'SketchUp model', '3DM': 'Rhino model',
    MAX: '3ds Max model', XLSX: 'Spreadsheet', XLS: 'Spreadsheet', CSV: 'Spreadsheet', DOCX: 'Document', DOC: 'Document', TXT: 'Text',
    ZIP: 'Archive', RAR: 'Archive', '7Z': 'Archive', MP4: 'Video', MOV: 'Video', PSD: 'Photoshop file',
  };
  if (named[x]) return named[x];
  const c = extClass(x);
  if (c === 'img') return 'Image';
  if (c === 'model') return '3D model';
  return x ? `${x} file` : 'File';
}

const svg = (d: string, fill = false) => `<svg class="icon" viewBox="0 0 24 24" ${fill ? 'fill="currentColor"' : 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'} aria-hidden="true">${d}</svg>`;
const ICON = {
  upload: svg('<path d="M12 16V4M6 10l6-6 6 6M5 20h14"/>'),
  down: svg('<path d="M12 4v12M6 10l6 6 6-6M5 20h14"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  pin: svg('<path d="M9 4h6l-1 6 4 4H6l4-4zM12 14v6"/>'),
  photo: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>'),
  file: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>'),
  dots: svg('<circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/>', true),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  users: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6"/>'),
  send: svg('<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>'),
  inbox: svg('<path d="M3 13h5l2 3h4l2-3h5M5 5h14l2 8v6H3v-6z"/>'),
  folder: svg('<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  folderPlus: svg('<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 10v6M9 13h6"/>'),
  home: svg('<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'),
  note: svg('<path d="M5 3h10l4 4v14H5z"/><path d="M9 10h6M9 14h6M9 18h4"/>'),
  eyeOff: svg('<path d="M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 9 6 9 6a17 17 0 0 1-3 3.5M6.6 7.6A17 17 0 0 0 3 12s4 6 9 6a9 9 0 0 0 4.4-1.2M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
  list: svg('<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>'),
  grid: svg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  x: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  chevR: svg('<path d="M9 6l6 6-6 6"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  open: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
};

// ---------- folders ----------
const me = () => state.device_id ?? '';
const keyE = (e: Entry) => `e${e.id}`;
const keyF = (f: Folder) => `f${f.id}`;
const entryOf = (k: string) => (k.startsWith('e') ? entries.find((e) => e.id === Number(k.slice(1))) : undefined);
const folderOf = (k: string) => (k.startsWith('f') ? fById.get(Number(k.slice(1))) : undefined);

function folderChain(id: number | null): Folder[] {
  const out: Folder[] = [];
  const guard = new Set<number>();
  for (let f = id == null ? undefined : fById.get(id); f && !guard.has(f.id); f = f.parent_id == null ? undefined : fById.get(f.parent_id)) {
    guard.add(f.id); out.unshift(f);
  }
  return out;
}
const folderPath = (id: number | null) => folderChain(id).map((f) => f.name).join(' › ');
const folderHidden = (id: number | null) => folderChain(id).some((f) => f.hidden);
const childFolders = (parent: number | null, hidden = false) =>
  folders.filter((f) => f.parent_id === parent && (hidden || !f.hidden)).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }));
function isInside(id: number, ancestor: number): boolean {
  return folderChain(id).some((f) => f.id === ancestor);
}

// ---------- entry status ----------
const latestDone = (e: Entry) => e.versions.find((v) => v.status === 'done');
const uploadingV = (e: Entry) => e.versions.find((v) => v.status === 'uploading');
const doneVersions = (e: Entry) => e.versions.filter((v) => v.status === 'done');
const hasMine = (v: Version) => v.device_id === me() || v.downloads.some((d) => d.device_id === me());
const vAt = (v: Version) => v.done_at ?? v.started_at;
const entryAt = (e: Entry) => { const l = latestDone(e) ?? uploadingV(e); return l ? vAt(l) : e.updated_at; };
const entryBy = (e: Entry) => (latestDone(e) ?? uploadingV(e))?.by ?? e.by ?? '';
const fileName = (e: Entry) => e.name;

/** Shown in the list? Files need a finished or running upload; backups only on request; nothing hidden. */
function visible(e: Entry): boolean {
  if (e.hidden || folderHidden(e.folder_id)) return false;
  if (e.type === 'file') {
    if (!latestDone(e) && !uploadingV(e)) return false;
    if (isBackupName(e.name) && !showBackups) return false;
  }
  return true;
}

type Status = { label: string; cls: string; isNew: boolean; unseen: boolean };
function status(e: Entry): Status | null {
  if (e.type !== 'file') {
    if (e.by_id && e.by_id !== me() && !seen.has(keyE(e))) return { label: 'New', cls: 'new', isNew: true, unseen: true };
    return null;
  }
  const up = uploadingV(e);
  if (up) return { label: `Uploading ${Math.floor((up.progress / Math.max(1, up.size)) * 100)}%`, cls: 'busy', isNew: false, unseen: false };
  const latest = latestDone(e);
  if (!latest) return { label: 'Failed', cls: 'err', isNew: false, unseen: false };
  if (latest.device_id === me() || latest.downloads.some((d) => d.device_id === me())) return null;
  const earlier = e.versions.some((v) => v.status === 'done' && v.id !== latest.id && hasMine(v));
  if (earlier) return { label: 'Updated', cls: 'rev', isNew: true, unseen: !seen.has(latest.id) };
  if (seen.has(latest.id)) return { label: 'Not downloaded', cls: 'plain', isNew: true, unseen: false };
  return { label: 'New', cls: 'new', isNew: true, unseen: true };
}
const seenId = (e: Entry) => (e.type === 'file' ? latestDone(e)?.id : keyE(e));

// ---------- rendering: first run ----------
function renderWelcome(error = '') {
  app.innerHTML = `<main class="welcome"><form class="card" id="reg" novalidate>
    <img src="/icon.png" alt="" width="44" height="44">
    <h1>Welcome to TalaStudio Upload</h1>
    <p>Type a name for this PC once. It shows next to everything you send, and you can change it any time.</p>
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

// ---------- rendering: the window ----------
function shell() {
  app.innerHTML = `
    <header class="top">
      <div class="brand"><img src="/icon.png" alt=""><span>TalaStudio Upload</span></div>
      <span class="who" id="who"></span>
      <button class="btn btn-ghost btn-sm" id="minibtn" title="Compact mode, always on top">${ICON.pin}<span>Compact</span></button>
      <button class="btn btn-ghost btn-sm" id="setbtn" aria-label="Settings">${ICON.gear}</button>
    </header>
    <div class="offline" id="offline" hidden>Not connected to the server. Uploads and the file list wait until the internet is back.</div>
    <div class="layout" id="layout">
      <nav class="side" id="side" aria-label="Places"></nav>
      <main class="main" id="main">
        <div class="drop" id="drop" role="button" tabindex="0">${ICON.upload}<strong>Drop files here</strong><span class="small muted">or click to choose</span></div>
        <div class="mini-sum" id="minisum"></div>
        <div class="toolbar" role="toolbar" aria-label="Find and add">
          <label class="search">${ICON.search}<input type="search" id="q" placeholder="Search everything" aria-label="Search files, links and notes"></label>
          <button class="btn btn-sm" id="newfolder">${ICON.folderPlus}<span class="hide-sm">New folder</span></button>
          <button class="btn btn-sm" id="addbtn">${ICON.plus}<span class="hide-sm">Link or text</span></button>
          <button class="btn btn-accent btn-sm" id="upbtn">${ICON.upload}<span>Upload</span></button>
        </div>
        <div class="crumbs-row">
          <nav class="crumbs" id="crumbs" aria-label="Location"></nav>
          <span class="small muted" id="list-count"></span>
          <select id="sort" aria-label="Sort">
            <option value="newest">Newest first</option><option value="name">Name A–Z</option><option value="type">Type</option>
          </select>
          <div class="seg" role="group" aria-label="Layout">
            <button class="btn btn-ghost btn-icon" id="lay-list" aria-label="List view" aria-pressed="true">${ICON.list}</button>
            <button class="btn btn-ghost btn-icon" id="lay-grid" aria-label="Grid view" aria-pressed="false">${ICON.grid}</button>
          </div>
        </div>
        <p class="section-title" id="jobs-title" hidden>Sending from this PC</p>
        <div class="jobs" id="jobs"></div>
        <div class="selbar" id="selbar" hidden></div>
        <div class="items" id="items"></div>
        <p class="small muted skipped" id="skipped" hidden></p>
      </main>
      <aside class="pane" id="pane" aria-label="Details" hidden></aside>
    </div>
    <div class="menu" id="menu" role="menu" hidden></div>
    <div class="toast" id="toast" role="status" hidden></div>
    <dialog id="prompt"></dialog>
    <dialog id="move"></dialog>
    <dialog id="add"></dialog>
    <dialog id="settings"></dialog>`;
  const drop = document.getElementById('drop') as HTMLElement;
  drop.onclick = () => void choose();
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void choose(); } };
  (document.getElementById('upbtn') as HTMLElement).onclick = () => void choose();
  (document.getElementById('addbtn') as HTMLElement).onclick = () => openAdd('link');
  (document.getElementById('newfolder') as HTMLElement).onclick = () => newFolder(locFolder());
  (document.getElementById('setbtn') as HTMLElement).onclick = openSettings;
  (document.getElementById('minibtn') as HTMLElement).onclick = toggleMini;
  const so = document.getElementById('sort') as HTMLSelectElement;
  so.value = sort;
  so.onchange = () => { sort = so.value as typeof sort; savePref('sort2', sort); renderItems(); };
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
  (document.getElementById('q') as HTMLInputElement).oninput = (e) => { query = (e.target as HTMLInputElement).value.toLowerCase().trim(); renderItems(); };
  const list = document.getElementById('items')!;
  list.addEventListener('click', onItemsClick);
  list.addEventListener('dblclick', onItemsDbl);
  list.addEventListener('change', onItemsChange);
  list.addEventListener('contextmenu', onItemsContext);
  list.addEventListener('keydown', onItemsKey);
  document.getElementById('side')!.addEventListener('click', onSideClick);
  document.getElementById('side')!.addEventListener('contextmenu', onSideContext);
  document.getElementById('crumbs')!.addEventListener('click', onSideClick);
  document.getElementById('selbar')!.addEventListener('click', onSelbarClick);
  document.getElementById('pane')!.addEventListener('click', onPaneClick);
  document.getElementById('skipped')!.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-showbak]')) { showBackups = !showBackups; renderItems(); }
  });
  document.getElementById('menu')!.addEventListener('click', onMenuClick);
  document.getElementById('toast')!.addEventListener('click', onToastClick);
  document.addEventListener('click', (e) => { if (!(e.target as HTMLElement).closest('#menu, [data-menu]')) closeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
  document.addEventListener('paste', onPaste);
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

// ---------- uploads panel ----------
function jobView(j: Job): string {
  const pct = j.size ? Math.floor((j.bytes / j.size) * 100) : 0;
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
      line = `<div class="small msg-ok">Sent. Everyone can see it now.</div>
        <div class="small jobnote"><input type="text" data-note="${j.version_id}" placeholder="What changed? (optional)" maxlength="500" value="${esc(j.note ?? '')}"><button class="btn btn-sm" data-savenote="${j.version_id}">Save</button></div>`;
      right = `<button class="btn btn-ghost btn-sm" data-dismiss="${j.local_id}">Close</button>`; break;
    case 'duplicate': line = `<div class="small msg-warn">${esc(j.message)}</div>`; right = `<button class="btn btn-ghost btn-sm" data-dismiss="${j.local_id}">Close</button>`; break;
    case 'failed': line = `<div class="small msg-err">${esc(j.message ?? 'Upload failed.')} Drop the file again to retry.</div>`; right = `<button class="btn btn-ghost btn-sm" data-dismiss="${j.local_id}">Close</button>`; break;
    case 'cancelled': line = '<div class="small muted">Cancelled.</div>'; right = `<button class="btn btn-ghost btn-sm" data-dismiss="${j.local_id}">Close</button>`; break;
  }
  return `<div class="card job" data-job="${j.local_id}"><div class="thumb">${thumb}</div>
    <div class="grow"><div class="item-title ellipsis">${esc(j.name)}</div>${line}</div>${right}</div>`;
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

// ---------- thumbnails ----------
function previewable(e: Entry) { return e.type === 'file' && /\.(png|jpe?g|webp|gif|bmp|pdf|tiff?)$/i.test(e.name); }
function iconFor(e: Entry): string {
  if (e.type === 'link') return ICON.link;
  if (e.type === 'note') return ICON.note;
  return extClass((e.ext ?? '').toUpperCase()) === 'img' ? ICON.photo : ICON.file;
}
function thumbFor(e: Entry): string {
  const v = latestDone(e);
  if (!v || !previewable(e)) return iconFor(e);
  const p = previews.get(v.id);
  if (p) return `<img src="${p}" alt="">`;
  if (!previews.has(v.id)) {
    previews.set(v.id, null);
    invoke<string | null>('preview', { versionId: v.id }).then((url) => {
      if (url) { previews.set(v.id, url); document.querySelectorAll<HTMLElement>(`[data-thumb="${v.id}"]`).forEach((x) => (x.innerHTML = `<img src="${url}" alt="">`)); }
    }).catch(() => undefined);
  }
  return iconFor(e);
}

// ---------- sidebar ----------
const VIEWS: { id: QuickView; label: string; icon: string }[] = [
  { id: 'recent', label: 'Recent', icon: ICON.clock },
  { id: 'others', label: 'From others', icon: ICON.users },
  { id: 'mine', label: 'Sent by me', icon: ICON.send },
  { id: 'new', label: 'Not downloaded', icon: ICON.inbox },
  { id: 'links', label: 'Links & notes', icon: ICON.link },
  { id: 'hidden', label: 'Hidden', icon: ICON.eyeOff },
];
function inView(e: Entry, v: QuickView): boolean {
  if (v === 'hidden') return false;
  if (!visible(e)) return false;
  switch (v) {
    case 'recent': return true;
    case 'others': return e.type === 'file' ? (latestDone(e) ?? uploadingV(e))!.device_id !== me() : e.by_id !== me();
    case 'mine': return e.type === 'file' ? e.versions.some((x) => x.device_id === me()) : e.by_id === me();
    case 'new': return !!status(e)?.isNew;
    case 'links': return e.type !== 'file';
  }
}
const locFolder = (): number | null => (loc.kind === 'folder' ? loc.id : null);
const isLoc = (l: Loc) => l.kind === loc.kind && l.id === loc.id;

function treeHtml(parent: number | null, depth: number): string {
  return childFolders(parent).map((f) => {
    const kids = childFolders(f.id).length > 0;
    const open = openF.has(f.id);
    const cur = loc.kind === 'folder' && loc.id === f.id;
    return `<div class="tree-row" style="--d:${depth}">
        ${kids ? `<button class="twisty ${open ? 'open' : ''}" data-twist="${f.id}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(f.name)}" aria-expanded="${open}">${ICON.chevR}</button>` : '<span class="twisty-sp"></span>'}
        <button class="nav" data-folder="${f.id}" aria-current="${cur ? 'page' : 'false'}">${ICON.folder}<span class="ellipsis">${esc(f.name)}</span></button>
      </div>${kids && open ? treeHtml(f.id, depth + 1) : ''}`;
  }).join('');
}

function renderSide() {
  const side = document.getElementById('side');
  if (!side) return;
  const vis = entries.filter(visible);
  const cnt = (v: QuickView) => vis.filter((e) => inView(e, v)).length;
  const hiddenN = entries.filter((e) => e.hidden).length + folders.filter((f) => f.hidden).length;
  // keep the open folder visible in the tree
  if (loc.kind === 'folder' && loc.id != null) for (const f of folderChain(loc.id).slice(0, -1)) openF.add(f.id);
  side.innerHTML = `<p class="side-title">Quick access</p>${VIEWS.map((v) => {
    const n = v.id === 'new' ? cnt('new') : v.id === 'hidden' ? hiddenN : 0;
    if (v.id === 'hidden' && !hiddenN) return '';
    return `<button class="nav" data-view="${v.id}" aria-current="${isLoc({ kind: 'view', id: v.id }) ? 'page' : 'false'}">${v.icon}<span class="ellipsis">${v.label}</span>${n ? `<span class="count">${n}</span>` : ''}</button>`;
  }).join('')}
  <p class="side-title">Folders</p>
  <button class="nav" data-folder="" aria-current="${loc.kind === 'folder' && loc.id === null ? 'page' : 'false'}">${ICON.home}<span class="ellipsis">All files</span></button>
  <div class="tree">${treeHtml(null, 0)}</div>`;
}

function renderCrumbs() {
  const c = document.getElementById('crumbs');
  if (!c) return;
  if (query) { c.innerHTML = `<h2>Search results</h2>`; return; }
  if (loc.kind === 'view') { c.innerHTML = `<h2>${esc(VIEWS.find((v) => v.id === (loc as { id: QuickView }).id)!.label)}</h2>`; return; }
  const chain = folderChain(loc.id);
  const parts = [`<button class="crumb" data-folder="">All files</button>`, ...chain.map((f, i) =>
    i === chain.length - 1 ? `<h2 class="crumb-cur">${esc(f.name)}</h2>` : `<button class="crumb" data-folder="${f.id}">${esc(f.name)}</button>`)];
  if (!chain.length) parts[0] = '<h2 class="crumb-cur">All files</h2>';
  c.innerHTML = parts.join(`<span class="crumb-sep">${ICON.chevR}</span>`);
}

// ---------- list ----------
type Row = { k: string; folder?: Folder; entry?: Entry };

function sortEntries(list: Entry[]): Entry[] {
  return list.sort((a, b) => (sort === 'name' ? fileName(a).localeCompare(fileName(b), 'en', { numeric: true, sensitivity: 'base' })
    : sort === 'type' ? typeLabel(a).localeCompare(typeLabel(b)) || fileName(a).localeCompare(fileName(b), 'en', { numeric: true })
      : entryAt(b).localeCompare(entryAt(a))));
}

function currentRows(): { rows: Row[]; hiddenBackups: number } {
  const hiddenBackups = entries.filter((e) => e.type === 'file' && !e.hidden && isBackupName(e.name) && (latestDone(e) || uploadingV(e))).length;
  const matches = (text: string) => text.toLowerCase().includes(query);
  if (query) {
    const fs = folders.filter((f) => !f.hidden && !folderHidden(f.id) && matches(f.name)).map((f) => ({ k: keyF(f), folder: f }));
    const es = sortEntries(entries.filter((e) => visible(e) && matches(`${e.name} ${e.code} ${e.url ?? ''} ${e.body ?? ''} ${entryBy(e)} ${folderPath(e.folder_id)} ${e.versions.map((v) => `${v.by} ${v.note ?? ''} ${v.original_name}`).join(' ')}`)))
      .map((e) => ({ k: keyE(e), entry: e }));
    return { rows: [...fs, ...es], hiddenBackups };
  }
  if (loc.kind === 'view' && loc.id === 'hidden') {
    const fs = folders.filter((f) => f.hidden).sort((a, b) => (b.hidden_at ?? '').localeCompare(a.hidden_at ?? '')).map((f) => ({ k: keyF(f), folder: f }));
    const es = entries.filter((e) => e.hidden).sort((a, b) => (b.hidden_at ?? '').localeCompare(a.hidden_at ?? '')).map((e) => ({ k: keyE(e), entry: e }));
    return { rows: [...fs, ...es], hiddenBackups: 0 };
  }
  if (loc.kind === 'view') {
    const v = loc.id;
    return { rows: sortEntries(entries.filter((e) => inView(e, v))).map((e) => ({ k: keyE(e), entry: e })), hiddenBackups };
  }
  const id = loc.id;
  const fs = childFolders(id).map((f) => ({ k: keyF(f), folder: f }));
  const es = sortEntries(entries.filter((e) => e.folder_id === id && visible(e))).map((e) => ({ k: keyE(e), entry: e }));
  return { rows: [...fs, ...es], hiddenBackups: entries.filter((e) => e.folder_id === id && e.type === 'file' && !e.hidden && isBackupName(e.name)).length };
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

function sizeOf(e: Entry): string {
  if (e.type !== 'file') return '';
  const v = latestDone(e) ?? uploadingV(e);
  return v ? mb(v.size) : '';
}

function subLine(e: Entry, showPath: boolean): string {
  const bits: string[] = [];
  if (showPath && e.folder_id != null) bits.push(`in ${esc(folderPath(e.folder_id))}`);
  if (e.type === 'link' && e.url) { try { bits.push(esc(new URL(e.url).hostname.replace(/^www\./, ''))); } catch { /* not a URL */ } }
  if (e.type === 'note' && e.body) bits.push(esc(e.body.replace(/\s+/g, ' ').slice(0, 90)));
  const note = latestDone(e)?.note;
  if (note) bits.push(esc(note));
  if (e.hidden) bits.push(`hidden by ${esc(e.hidden_by ?? 'someone')} ${esc(when(e.hidden_at))}`);
  return bits.join(' · ');
}

function dlButton(e: Entry): string {
  if (e.type === 'link') return `<button class="btn btn-sm" data-act="open" data-k="${keyE(e)}">${ICON.open}<span class="hide-sm">Open</span></button>`;
  if (e.type !== 'file') return '';
  const v = latestDone(e);
  if (!v) return '';
  const d = downloads.get(v.id);
  if (d?.error) return `<span class="small msg-err ellipsis" title="${esc(d.error)}">Download failed</span>`;
  if (d?.path) return `<button class="btn btn-sm" data-act="reveal" data-k="${keyE(e)}">Show in folder</button>`;
  if (d) return `<span class="small muted">${d.total ? `${Math.floor((d.bytes / d.total) * 100)}%` : 'Downloading…'}</span>`;
  return `<button class="btn btn-sm" data-act="download" data-k="${keyE(e)}" aria-label="Download ${esc(e.name)}">${ICON.down}<span class="hide-sm">Download</span></button>`;
}

function rowHtml(r: Row, showPath: boolean): string {
  const sel = selected.has(r.k);
  const cur = current === r.k;
  const foc = focusKey === r.k;
  const cls = `${sel ? 'sel' : ''} ${cur ? 'cur' : ''} ${foc ? 'focus' : ''}`;
  const pick = `<input type="checkbox" class="pick" data-sel="${r.k}" aria-label="Select" ${sel ? 'checked' : ''}>`;
  const menuBtn = (label: string) => `<button class="btn btn-ghost btn-icon" data-menu="${r.k}" aria-label="More actions for ${esc(label)}" aria-haspopup="menu">${ICON.dots}</button>`;
  if (r.folder) {
    const f = r.folder;
    const n = entries.filter((e) => e.folder_id === f.id && visible(e)).length + childFolders(f.id).length;
    const sub = f.hidden ? `hidden by ${esc(f.hidden_by ?? 'someone')} ${esc(when(f.hidden_at))}` : showPath && f.parent_id != null ? `in ${esc(folderPath(f.parent_id))}` : '';
    if (layout === 'grid') {
      return `<div class="tile folder-tile ${cls}" data-row="${r.k}" tabindex="0">
        <div class="tile-thumb">${ICON.folder}</div>${pick.replace('class="pick"', 'class="pick tile-pick"')}
        <div class="tile-body"><div class="item-title ellipsis" title="${esc(f.name)}">${esc(f.name)}</div><div class="small muted ellipsis">${n} item${n === 1 ? '' : 's'}</div></div>
        ${menuBtn(f.name).replace('btn-icon"', 'btn-icon tile-menu"')}</div>`;
    }
    return `<div class="frow ${cls}" data-row="${r.k}" tabindex="0" role="row">
      <span class="c-pick">${pick}</span>
      <span class="c-name"><span class="ficon folder-ic">${ICON.folder}</span><span class="grow"><span class="item-title ellipsis">${esc(f.name)}</span>${sub ? `<span class="small muted ellipsis">${sub}</span>` : ''}</span></span>
      <span class="c-type">Folder</span>
      <span class="c-when">${esc(when(f.updated_at))}</span>
      <span class="c-size">${n} item${n === 1 ? '' : 's'}</span>
      <span class="c-act">${f.hidden ? `<button class="btn btn-sm" data-act="restore" data-k="${r.k}">Restore</button>` : ''}${menuBtn(f.name)}</span>
    </div>`;
  }
  const e = r.entry!;
  const st = status(e);
  const pill = st ? `<span class="pill ${st.cls}">${esc(st.label)}</span>` : '';
  const ext = (e.ext ?? '').toUpperCase();
  const tv = latestDone(e);
  if (layout === 'grid') {
    return `<div class="tile ${cls}" data-row="${r.k}" tabindex="0">
      <div class="tile-thumb" data-thumb="${tv?.id ?? ''}">${thumbFor(e)}${e.type === 'file' && ext ? `<span class="tile-ext">${esc(ext)}</span>` : ''}</div>
      ${pick.replace('class="pick"', 'class="pick tile-pick"')}
      <div class="tile-body"><div class="item-title ellipsis" title="${esc(e.name)}">${esc(e.name)}</div>
        <div class="small muted ellipsis">${esc(entryBy(e))} · ${esc(when(entryAt(e)))}</div>
        <div class="tile-foot">${e.type === 'file' ? extBadge(ext) : `<span class="small muted">${typeLabel(e)}</span>`}${pill}</div></div>
      ${menuBtn(e.name).replace('btn-icon"', 'btn-icon tile-menu"')}</div>`;
  }
  const sub = subLine(e, showPath);
  return `<div class="frow ${cls}" data-row="${r.k}" tabindex="0" role="row">
    <span class="c-pick">${pick}</span>
    <span class="c-name"><span class="ficon" data-thumb="${tv?.id ?? ''}">${thumbFor(e)}</span>
      <span class="grow"><span class="item-title ellipsis">${esc(e.name)} ${pill}</span>${sub ? `<span class="small muted ellipsis">${sub}</span>` : ''}</span></span>
    <span class="c-type">${e.type === 'file' ? extBadge(ext) : ''}<span class="ellipsis">${esc(typeLabel(e))}</span></span>
    <span class="c-when"><span class="ellipsis">${esc(when(entryAt(e)))}</span><span class="small muted ellipsis">${esc(entryBy(e))}</span></span>
    <span class="c-size">${sizeOf(e)}</span>
    <span class="c-act">${e.hidden ? `<button class="btn btn-sm" data-act="restore" data-k="${r.k}">Restore</button>` : dlButton(e)}${menuBtn(e.name)}</span>
  </div>`;
}

let lastRows: Row[] = [];
function renderItems() {
  const box = document.getElementById('items');
  if (!box) return;
  const { rows, hiddenBackups } = currentRows();
  lastRows = rows;
  renderSide();
  renderCrumbs();
  for (const k of [...selected]) if (!rows.some((r) => r.k === k)) selected.delete(k);
  const nE = rows.filter((r) => r.entry).length, nF = rows.length - nE;
  document.getElementById('list-count')!.textContent = rows.length
    ? [nF ? `${nF} folder${nF === 1 ? '' : 's'}` : '', nE ? `${nE} item${nE === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ') : '';
  const sk = document.getElementById('skipped')!;
  sk.hidden = !hiddenBackups && !skippedNote;
  sk.innerHTML = [skippedNote ? esc(skippedNote) : '', hiddenBackups ? `${showBackups ? 'Backup files (.bak, .dwl) are shown.' : `${hiddenBackups} backup file${hiddenBackups === 1 ? '' : 's'} (.bak, .dwl) hidden.`} <button class="link" data-showbak>${showBackups ? 'Hide them' : 'Show'}</button>` : ''].filter(Boolean).join(' ');
  renderSelbar();
  box.className = `items ${layout}`;
  if (!rows.length) {
    let msg: string;
    if (query) msg = `Nothing matches “${esc(query)}”.`;
    else if (loc.kind === 'view') msg = loc.id === 'new' ? 'Everything is downloaded.' : loc.id === 'hidden' ? 'Nothing is hidden.' : loc.id === 'links' ? 'No links or notes yet. Use “Link or text” to add one, or press Ctrl+V with a copied link.' : 'Nothing here yet.';
    else msg = '';
    box.innerHTML = msg ? `<div class="empty">${msg}</div>`
      : `<div class="empty first"><div class="drop-hint" data-pick>${ICON.upload}<strong>${loc.kind === 'folder' && loc.id != null ? 'This folder is empty' : 'Send your first file'}</strong><span class="small muted">Drag files into this window, click here to choose, or press Ctrl+V to paste a link, text or screenshot.</span></div></div>`;
    renderPane();
    renderMiniSum();
    return;
  }
  const showPath = !!query || loc.kind === 'view';
  const head = layout === 'list' ? `<div class="fhead" role="row"><span class="c-pick"></span><span class="c-name">Name</span><span class="c-type">Type</span><span class="c-when">Last updated</span><span class="c-size">Size</span><span class="c-act"></span></div>` : '';
  let html = '';
  const bucketed = sort === 'newest' && loc.kind === 'view' && loc.id !== 'hidden' && !query;
  if (bucketed) {
    let bucket = '';
    for (const r of rows) {
      const b = dateBucket(r.entry ? entryAt(r.entry) : r.folder!.updated_at);
      if (b !== bucket) { html += `${bucket ? '</div>' : ''}<h3 class="bucket">${esc(b)}</h3><div class="bucket-body">${head}`; bucket = b; }
      html += rowHtml(r, showPath);
    }
    html += '</div>';
  } else {
    html = `<div class="bucket-body">${head}${rows.map((r) => rowHtml(r, showPath)).join('')}</div>`;
  }
  box.innerHTML = html;
  renderPane();
  renderMiniSum();
}

function renderSelbar() {
  const bar = document.getElementById('selbar');
  if (!bar) return;
  bar.hidden = selected.size === 0;
  if (!selected.size) { bar.innerHTML = ''; return; }
  const hiddenView = loc.kind === 'view' && loc.id === 'hidden';
  const files = [...selected].map(entryOf).filter((e): e is Entry => !!e && e.type === 'file');
  bar.innerHTML = `<span><b>${selected.size}</b> selected</span>
    ${files.length ? `<button class="btn btn-sm" data-sact="download">${ICON.down}Download</button>` : ''}
    ${hiddenView ? '<button class="btn btn-sm" data-sact="restore">Restore</button>' : `<button class="btn btn-ghost btn-sm" data-sact="move">Move to…</button><button class="btn btn-ghost btn-sm" data-sact="hide">Hide</button>`}
    <button class="btn btn-ghost btn-icon" data-sact="clear" aria-label="Clear selection">${ICON.x}</button>`;
}

// ---------- details pane ----------
function actSentence(a: Activity): string {
  const who = esc(a.by ?? 'Someone');
  const d = a.detail ?? {};
  switch (a.action) {
    case 'uploaded': return `${who} uploaded it`;
    case 'updated': return `${who} sent a newer copy`;
    case 'renamed': return `${who} renamed it${d.from ? ` from “${esc(d.from)}”` : ''}`;
    case 'moved': { const to = d.to == null ? 'All files' : fById.get(Number(d.to))?.name; return `${who} moved it${to ? ` to ${esc(to)}` : ''}`; }
    case 'hidden': return `${who} hid it`;
    case 'restored': return `${who} brought it back`;
    case 'link_added': return `${who} added this link`;
    case 'note_added': return `${who} wrote this note`;
    case 'note_edited': return `${who} edited the note`;
    default: return `${who} ${esc(a.action.replace(/_/g, ' '))}`;
  }
}

function paneFile(e: Entry): string {
  const v = latestDone(e);
  const up = uploadingV(e);
  const dl = v ? downloads.get(v.id) : undefined;
  const older = doneVersions(e).slice(1);
  const takers = v ? [...new Map(v.downloads.filter((d) => d.device_id !== v.device_id).map((d) => [d.device_id, d])).values()] : [];
  return `<div class="pane-thumb" data-thumb="${v?.id ?? ''}">${thumbFor(e)}</div>
    <h2 class="pane-title">${esc(e.name)}</h2>
    <p class="small muted">${esc(typeLabel(e))}${v ? ` · ${mb(v.size)}` : ''}${e.folder_id != null ? ` · in ${esc(folderPath(e.folder_id))}` : ''}</p>
    ${up ? `<p class="small">${esc(up.by)} is sending a newer copy… ${Math.floor((up.progress / Math.max(1, up.size)) * 100)}%</p><div class="bar"><i style="width:${Math.floor((up.progress / Math.max(1, up.size)) * 100)}%"></i></div>` : ''}
    <div class="pane-actions">
      ${v ? (dl?.path ? `<button class="btn btn-accent btn-sm" data-pact="open">${ICON.open}Open</button><button class="btn btn-sm" data-pact="reveal">Show in folder</button>`
        : dl && !dl.error ? `<span class="small muted">Downloading… ${dl.total ? Math.floor((dl.bytes / dl.total) * 100) : 0}%</span>`
          : `<button class="btn btn-accent btn-sm" data-pact="download">${ICON.down}Download</button><button class="btn btn-sm" data-pact="open">Open</button>`) : ''}
      ${v?.link ? `<button class="btn btn-ghost btn-sm" data-pact="drive">Google Drive</button>` : ''}
    </div>
    ${dl?.error ? `<p class="small msg-err">${esc(dl.error)}</p>` : ''}
    ${v ? `<h3 class="pane-h">Latest</h3><p class="small">${esc(v.by)} · ${esc(longDate(vAt(v)))}${v.note ? `<br>${esc(v.note)}` : ''}</p>` : ''}
    ${takers.length ? `<p class="small muted">Downloaded by ${takers.map((t) => esc(t.by)).join(', ')}</p>` : ''}
    ${e.activity.length ? `<h3 class="pane-h">What changed</h3><ul class="acts">${e.activity.map((a) => `<li>${actSentence(a)}<span class="small muted"> · ${esc(when(a.at))}</span></li>`).join('')}</ul>` : ''}
    ${older.length ? `<h3 class="pane-h">Earlier copies</h3><ul class="older">${older.map((o) => {
      const od = downloads.get(o.id);
      return `<li><div class="grow"><div class="small">${esc(longDate(vAt(o)))} · ${esc(o.by)}</div><div class="small muted ellipsis">${esc(o.note || o.original_name)} · ${mb(o.size)}</div></div>
        ${od?.path ? `<button class="btn btn-ghost btn-sm" data-reveal="${esc(od.path)}">Show</button>` : od && !od.error ? '<span class="small muted">…</span>' : `<button class="btn btn-ghost btn-sm" data-dl="${o.id}">Download</button>`}</li>`;
    }).join('')}</ul>` : ''}`;
}

function paneLink(e: Entry): string {
  return `<div class="pane-thumb">${ICON.link}</div>
    <h2 class="pane-title">${esc(e.name)}</h2>
    <p class="small muted pane-url">${esc(e.url ?? '')}</p>
    <div class="pane-actions"><button class="btn btn-accent btn-sm" data-pact="open">${ICON.open}Open link</button><button class="btn btn-sm" data-pact="copy">Copy link</button></div>
    ${e.body ? `<h3 class="pane-h">Note</h3><p class="pane-body">${esc(e.body)}</p>` : ''}
    <p class="small muted">Added by ${esc(e.by ?? '')} · ${esc(longDate(e.created_at))}${e.folder_id != null ? ` · in ${esc(folderPath(e.folder_id))}` : ''}</p>
    ${e.activity.length ? `<h3 class="pane-h">What changed</h3><ul class="acts">${e.activity.map((a) => `<li>${actSentence(a)}<span class="small muted"> · ${esc(when(a.at))}</span></li>`).join('')}</ul>` : ''}`;
}

function paneNote(e: Entry): string {
  if (editingNote) {
    return `<form class="note-edit" id="noteform">
      <label class="small muted" for="nt-title">Title</label><input type="text" id="nt-title" maxlength="250" value="${esc(e.name)}">
      <label class="small muted" for="nt-body">Text</label><textarea id="nt-body" rows="14" maxlength="20000">${esc(e.body ?? '')}</textarea>
      <div class="pane-actions"><button class="btn btn-accent btn-sm" type="submit">Save</button><button class="btn btn-ghost btn-sm" type="button" data-pact="cancel-edit">Cancel</button></div>
      <p class="field-error" id="nt-err" hidden></p></form>`;
  }
  return `<div class="pane-thumb">${ICON.note}</div>
    <h2 class="pane-title">${esc(e.name)}</h2>
    <div class="pane-actions"><button class="btn btn-sm" data-pact="edit">Edit</button><button class="btn btn-sm" data-pact="copy">Copy text</button>
      ${e.drive_link ? `<button class="btn btn-ghost btn-sm" data-pact="drive">Google Drive</button>` : ''}</div>
    <div class="pane-body note-body">${esc(e.body ?? '')}</div>
    <p class="small muted">Written by ${esc(e.by ?? '')} · ${esc(longDate(e.created_at))}${e.folder_id != null ? ` · in ${esc(folderPath(e.folder_id))}` : ''}</p>
    ${e.activity.length ? `<h3 class="pane-h">What changed</h3><ul class="acts">${e.activity.map((a) => `<li>${actSentence(a)}<span class="small muted"> · ${esc(when(a.at))}</span></li>`).join('')}</ul>` : ''}`;
}

function paneFolder(f: Folder): string {
  const n = entries.filter((e) => e.folder_id === f.id && visible(e)).length;
  const sub = childFolders(f.id).length;
  return `<div class="pane-thumb folder-ic">${ICON.folder}</div>
    <h2 class="pane-title">${esc(f.name)}</h2>
    <p class="small muted">${sub ? `${sub} folder${sub === 1 ? '' : 's'}, ` : ''}${n} item${n === 1 ? '' : 's'}${f.parent_id != null ? ` · in ${esc(folderPath(f.parent_id))}` : ''}</p>
    <div class="pane-actions">${f.hidden ? '<button class="btn btn-accent btn-sm" data-pact="restore">Restore</button>' : `<button class="btn btn-accent btn-sm" data-pact="open">Open folder</button><button class="btn btn-sm" data-pact="rename">Rename</button>`}</div>
    <p class="small muted">${f.auto ? 'Made automatically from the file names.' : `Made by ${esc(f.by ?? 'someone')} · ${esc(longDate(f.created_at))}`}</p>`;
}

function renderPane() {
  const pane = document.getElementById('pane');
  const lay = document.getElementById('layout');
  if (!pane || !lay) return;
  const e = current ? entryOf(current) : undefined;
  const f = current ? folderOf(current) : undefined;
  if (!e && !f) { current = null; editingNote = false; pane.hidden = true; lay.classList.remove('with-pane'); return; }
  // keep the note editor (and what is typed in it) while the list refreshes
  if (editingNote && pane.querySelector('#noteform') && !pane.hidden) return;
  pane.hidden = false; lay.classList.add('with-pane');
  const body = e ? (e.type === 'link' ? paneLink(e) : e.type === 'note' ? paneNote(e) : paneFile(e)) : paneFolder(f!);
  pane.innerHTML = `<div class="pane-top"><button class="btn btn-ghost btn-icon" data-pact="close" aria-label="Close details">${ICON.x}</button></div>${body}`;
  const form = pane.querySelector<HTMLFormElement>('#noteform');
  if (form && e) {
    (pane.querySelector('#nt-body') as HTMLTextAreaElement).focus();
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const title = (pane.querySelector('#nt-title') as HTMLInputElement).value.trim();
      const text = (pane.querySelector('#nt-body') as HTMLTextAreaElement).value;
      const err = pane.querySelector('#nt-err') as HTMLElement;
      try {
        await api('POST', `/api/v2/notes/${e.id}`, { title, body: text });
        e.name = title || e.name; e.body = text; editingNote = false; renderPane();
        notice('Note saved.');
      } catch (x) { err.hidden = false; err.textContent = String(x); }
    };
  }
}

function showDetails(k: string) {
  current = k; editingNote = false;
  const e = entryOf(k);
  if (e) { const id = seenId(e); if (id && !seen.has(id)) { markSeen([id]); return; } }
  renderItems();
}

async function onPaneClick(ev: Event) {
  const t = ev.target as HTMLElement;
  const dl = t.closest<HTMLElement>('[data-dl]');
  if (dl) { void download(dl.dataset.dl!); return; }
  const rv = t.closest<HTMLElement>('[data-reveal]');
  if (rv) { invoke('reveal', { path: rv.dataset.reveal! }).catch((x) => notice(String(x))); return; }
  const a = t.closest<HTMLElement>('[data-pact]')?.dataset.pact;
  if (!a || !current) return;
  if (a === 'close') { current = null; editingNote = false; renderItems(); return; }
  if (a === 'edit') { editingNote = true; renderPane(); return; }
  if (a === 'cancel-edit') { editingNote = false; const p = document.getElementById('pane'); if (p) p.innerHTML = ''; renderPane(); return; }
  await doAction(a, current);
}

// ---------- actions ----------
async function doAction(a: string, k: string) {
  const e = entryOf(k);
  const f = folderOf(k);
  switch (a) {
    case 'open': return openRow(k);
    case 'download': if (e) return downloadEntry(e); break;
    case 'reveal': { const p = e && pathOf(e); if (p) invoke('reveal', { path: p }).catch((x) => notice(String(x))); break; }
    case 'drive': { const l = e?.type === 'note' ? e.drive_link : e && latestDone(e)?.link; if (l) invoke('open_link', { url: l }).catch((x) => notice(String(x))); break; }
    case 'copy': {
      const text = e?.type === 'link' ? e.url : e?.type === 'note' ? e.body : e?.name ?? f?.name;
      try { await navigator.clipboard.writeText(text ?? ''); notice('Copied.'); } catch { notice('Could not copy.'); }
      break;
    }
    case 'rename': return rename(k);
    case 'move': return openMove([k]);
    case 'hide': return setHidden([k], true);
    case 'restore': return setHidden([k], false);
    case 'details': return showDetails(k);
    case 'newfolder': if (f) return newFolder(f.id); break;
    case 'select': if (selected.has(k)) selected.delete(k); else selected.add(k); renderItems(); break;
  }
}

const pathOf = (e: Entry) => { const v = latestDone(e); return v ? downloads.get(v.id)?.path : undefined; };

async function openRow(k: string) {
  const f = folderOf(k);
  if (f) { if (f.hidden) { showDetails(k); return; } go({ kind: 'folder', id: f.id }); return; }
  const e = entryOf(k);
  if (!e) return;
  if (e.type === 'link') { if (e.url) invoke('open_url', { url: e.url }).catch((x) => notice(String(x))); markSeen([keyE(e)]); return; }
  if (e.type === 'note') { showDetails(k); return; }
  const v = latestDone(e);
  if (!v) return;
  let p = downloads.get(v.id)?.path;
  if (!p) p = await download(v.id);
  if (p) invoke('open_file', { path: p }).catch((x) => notice(String(x)));
}

function downloadEntry(e: Entry) {
  const v = latestDone(e);
  if (v && !downloads.get(v.id)?.path) void download(v.id);
}

async function download(id: string): Promise<string | undefined> {
  seen.add(id);
  downloads.set(id, { bytes: 0, total: 0 });
  renderItems();
  let path: string | undefined;
  try {
    path = await invoke<string>('download', { versionId: id });
    downloads.set(id, { bytes: 0, total: 0, path });
  } catch (x) {
    downloads.set(id, { bytes: 0, total: 0, error: String(x) });
  }
  renderItems();
  return path;
}

function markSeen(ids: string[]) {
  const fresh = ids.filter((i) => !seen.has(i));
  for (const i of fresh) seen.add(i);
  renderItems();
  if (fresh.length) void invoke('mark_seen', { ids: fresh }).catch(() => undefined);
}

function go(l: Loc) {
  loc = l; selected.clear();
  if (query) { query = ''; const q = document.getElementById('q') as HTMLInputElement | null; if (q) q.value = ''; }
  renderItems();
  document.getElementById('main')!.scrollTop = 0;
}

/** Where a drop, upload or paste lands: the open folder, or (in Recent and the other quick views) the folder from the name. */
function target(): Target {
  if (loc.kind === 'folder') return loc.id ?? '';
  return 'auto';
}

async function choose() {
  const r = await pickFiles({ multiple: true, directory: false, title: 'Choose files to send' });
  if (!r) return;
  await addFiles(Array.isArray(r) ? r : [r], target());
}

async function addFiles(paths: string[], to: Target) {
  const infos = await invoke<FileInfo[]>('file_info', { paths });
  const real = infos.filter((f) => f.is_file && f.size > 0);
  // backup and lock files are not sent (owner decision 1 Dec 2026)
  const backups = real.filter((f) => isBackupName(f.name));
  skippedNote = backups.length ? `Not sent: ${backups.slice(0, 3).map((f) => f.name).join(', ')}${backups.length > 3 ? ` and ${backups.length - 3} more` : ''} (backup files).` : '';
  renderItems();
  for (const f of real.filter((x) => !isBackupName(x.name))) void send(f.path, f.name, to);
}

async function send(path: string, name: string, to: Target) {
  const code = itemName(name), kind = kindOf(name);
  try {
    const j = await invoke<Job>('start_upload', { path, code, kind, note: null, folder: to });
    jobs.set(j.local_id, j);
    renderJobs();
  } catch (x) {
    const id = `x${Date.now()}`;
    jobs.set(id, { local_id: id, path, name, size: 0, code, kind, note: null, state: 'failed', bytes: 0, version_id: null, version: null, stored_name: null, message: String(x), started_ms: Date.now() });
    renderJobs();
  }
}

// ---------- name prompt (new folder, rename) ----------
function ask(title: string, label: string, value: string, okText: string, run: (v: string) => Promise<void>) {
  const dlg = document.getElementById('prompt') as HTMLDialogElement;
  dlg.innerHTML = `<form class="dlg" id="askform" novalidate><h2>${esc(title)}</h2>
    <label class="small muted" for="askv">${esc(label)}</label>
    <input type="text" id="askv" maxlength="200" value="${esc(value)}" autocomplete="off">
    <p class="field-error" id="askerr" hidden></p>
    <footer><span></span><span class="row"><button class="btn btn-ghost" type="button" id="askno">Cancel</button><button class="btn btn-accent" type="submit" id="askok">${esc(okText)}</button></span></footer></form>`;
  dlg.showModal();
  const inp = dlg.querySelector('#askv') as HTMLInputElement;
  inp.focus();
  const dot = value.lastIndexOf('.');
  inp.setSelectionRange(0, dot > 0 && dot > value.length - 9 ? dot : value.length);
  (dlg.querySelector('#askno') as HTMLElement).onclick = () => dlg.close();
  (dlg.querySelector('#askform') as HTMLFormElement).onsubmit = async (ev) => {
    ev.preventDefault();
    const v = inp.value.trim();
    const err = dlg.querySelector('#askerr') as HTMLElement;
    if (!v) { err.hidden = false; err.textContent = 'Type a name.'; inp.setAttribute('aria-invalid', 'true'); return; }
    const ok = dlg.querySelector('#askok') as HTMLButtonElement;
    ok.disabled = true;
    try { await run(v); dlg.close(); } catch (x) { err.hidden = false; err.textContent = String(x); ok.disabled = false; }
  };
}

function newFolder(parent: number | null) {
  ask('New folder', parent == null ? 'Folder name (in All files)' : `Folder name (in ${folderPath(parent)})`, '', 'Create', async (name) => {
    const r = await api<{ id?: number; r?: { id?: number } }>('POST', '/api/v2/folders', { parent_id: parent, name });
    const id = Number(r.id ?? r.r?.id ?? 0);
    if (parent != null) openF.add(parent);
    notice(`Folder “${name}” made.`);
    if (id) {
      // the feed arrives in a moment; open the new folder as soon as it is there
      const want = id;
      const t0 = Date.now();
      const wait = () => { if (fById.has(want)) go({ kind: 'folder', id: want }); else if (Date.now() - t0 < 8000) setTimeout(wait, 300); };
      wait();
    }
  });
}

function rename(k: string) {
  const e = entryOf(k), f = folderOf(k);
  if (f) {
    ask('Rename folder', 'New name', f.name, 'Rename', async (name) => {
      await api('POST', `/api/v2/folders/${f.id}`, { name });
      f.name = name; renderItems();
    });
  } else if (e) {
    ask(`Rename ${e.type === 'file' ? 'file' : e.type}`, 'New name', e.name, 'Rename', async (name) => {
      await api('POST', `/api/v2/entries/${e.id}`, { name });
      e.name = name; renderItems();
    });
  }
}

async function setHidden(keys: string[], hidden: boolean) {
  let done = 0; let err = '';
  for (const k of keys) {
    const e = entryOf(k), f = folderOf(k);
    try {
      if (e) { await api('POST', `/api/v2/entries/${e.id}`, { hidden }); e.hidden = hidden; e.hidden_at = hidden ? new Date().toISOString() : null; e.hidden_by = hidden ? state.name : null; done++; }
      if (f) { await api('POST', `/api/v2/folders/${f.id}`, { hidden }); f.hidden = hidden; f.hidden_at = hidden ? new Date().toISOString() : null; f.hidden_by = hidden ? state.name : null; done++; }
    } catch (x) { err = String(x); }
  }
  selected.clear();
  if (current && keys.includes(current) && hidden) current = null;
  renderItems();
  if (err) notice(err);
  else if (done) notice(hidden ? `${done === 1 ? 'Hidden' : `${done} hidden`}. Everyone can bring ${done === 1 ? 'it' : 'them'} back from Hidden.` : `${done === 1 ? 'Brought back' : `${done} brought back`}.`, hidden ? keys : undefined);
}

// ---------- move dialog ----------
function openMove(keys: string[]) {
  const dlg = document.getElementById('move') as HTMLDialogElement;
  const movingFolders = keys.map(folderOf).filter((f): f is Folder => !!f);
  const blocked = (id: number) => movingFolders.some((m) => isInside(id, m.id));
  const firstE = entryOf(keys[0]); const firstF = folderOf(keys[0]);
  let pick: number | null = firstE ? firstE.folder_id : firstF ? firstF.parent_id : null;
  const opts = (parent: number | null, depth: number): string => childFolders(parent).map((f) => blocked(f.id) ? '' :
    `<label class="mv-row" style="--d:${depth}"><input type="radio" name="mv" value="${f.id}" ${pick === f.id ? 'checked' : ''}>${ICON.folder}<span class="ellipsis">${esc(f.name)}</span></label>${opts(f.id, depth + 1)}`).join('');
  const what = keys.length === 1 ? `“${firstE?.name ?? firstF?.name ?? ''}”` : `${keys.length} items`;
  dlg.innerHTML = `<form class="dlg" id="mvform"><h2>Move ${esc(what)}</h2>
    <div class="mv-list" role="radiogroup" aria-label="Folder">
      <label class="mv-row" style="--d:0"><input type="radio" name="mv" value="" ${pick === null ? 'checked' : ''}>${ICON.home}<span>All files (top level)</span></label>
      ${opts(null, 0)}
    </div>
    <p class="field-error" id="mverr" hidden></p>
    <footer><button class="btn btn-ghost btn-sm" type="button" id="mvnew">${ICON.folderPlus}New folder</button>
      <span class="row"><button class="btn btn-ghost" type="button" id="mvno">Cancel</button><button class="btn btn-accent" type="submit" id="mvok">Move here</button></span></footer></form>`;
  dlg.showModal();
  dlg.querySelector<HTMLInputElement>('input[name="mv"]:checked')?.scrollIntoView({ block: 'center' });
  (dlg.querySelector('#mvno') as HTMLElement).onclick = () => dlg.close();
  (dlg.querySelector('#mvnew') as HTMLElement).onclick = () => {
    const sel = dlg.querySelector<HTMLInputElement>('input[name="mv"]:checked');
    pick = sel && sel.value ? Number(sel.value) : null;
    dlg.close();
    ask('New folder', pick == null ? 'Folder name (in All files)' : `Folder name (in ${folderPath(pick)})`, '', 'Create and move here', async (name) => {
      const r = await api<{ id?: number; r?: { id?: number } }>('POST', '/api/v2/folders', { parent_id: pick, name });
      const id = Number(r.id ?? r.r?.id ?? 0);
      if (!id) throw new Error('The folder was not made.');
      await moveTo(keys, id);
    });
  };
  (dlg.querySelector('#mvform') as HTMLFormElement).onsubmit = async (ev) => {
    ev.preventDefault();
    const sel = dlg.querySelector<HTMLInputElement>('input[name="mv"]:checked');
    const to = sel && sel.value ? Number(sel.value) : null;
    const ok = dlg.querySelector('#mvok') as HTMLButtonElement;
    ok.disabled = true;
    try { await moveTo(keys, to); dlg.close(); }
    catch (x) { const err = dlg.querySelector('#mverr') as HTMLElement; err.hidden = false; err.textContent = String(x); ok.disabled = false; }
  };
}

async function moveTo(keys: string[], to: number | null) {
  let n = 0;
  for (const k of keys) {
    const e = entryOf(k), f = folderOf(k);
    if (e && e.folder_id !== to) { await api('POST', `/api/v2/entries/${e.id}`, { folder_id: to }); e.folder_id = to; n++; }
    if (f && f.parent_id !== to && f.id !== to) { await api('POST', `/api/v2/folders/${f.id}`, { parent_id: to }); f.parent_id = to; n++; }
  }
  selected.clear();
  renderItems();
  if (n) notice(`Moved ${n === 1 ? '' : `${n} items `}to ${to == null ? 'All files' : folderPath(to)}.`);
}

// ---------- add: link, text, screenshot ----------
type AddTab = 'file' | 'link' | 'text' | 'shot';
let shot: { name: string; data: string; url: string } | null = null;

function addTargetLabel(): string {
  const t = target();
  return t === 'auto' ? 'the folder that matches its name' : t === '' ? 'All files' : folderPath(t);
}

function openAdd(tab: AddTab, prefill?: { url?: string; text?: string }) {
  const dlg = document.getElementById('add') as HTMLDialogElement;
  const where = loc.kind === 'folder' ? (loc.id == null ? 'All files' : folderPath(loc.id)) : 'All files';
  const tabs: [AddTab, string][] = [['file', 'File'], ['link', 'Link'], ['text', 'Text'], ['shot', 'Screenshot']];
  dlg.innerHTML = `<div class="dlg add-dlg"><div class="dlg-head"><h2 class="grow">Add to ${esc(where)}</h2><button class="btn btn-ghost btn-icon" id="addx" aria-label="Close">${ICON.x}</button></div>
    <div class="tabs" role="tablist">${tabs.map(([id, l]) => `<button role="tab" class="tab" data-tab="${id}" aria-selected="${id === tab}">${l}</button>`).join('')}</div>
    <div class="tabpanel" id="addpanel"></div></div>`;
  if (!dlg.open) dlg.showModal();
  (dlg.querySelector('#addx') as HTMLElement).onclick = () => dlg.close();
  dlg.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => (b.onclick = () => openAdd(b.dataset.tab as AddTab)));
  const panel = dlg.querySelector('#addpanel') as HTMLElement;
  const folderId = loc.kind === 'folder' ? loc.id : null;
  if (tab === 'file') {
    panel.innerHTML = `<div class="drop-hint" id="addpick">${ICON.upload}<strong>Choose files</strong><span class="small muted">Or drag files anywhere into the window. They go to ${esc(addTargetLabel())}.</span></div>`;
    (panel.querySelector('#addpick') as HTMLElement).onclick = () => { dlg.close(); void choose(); };
  } else if (tab === 'link') {
    panel.innerHTML = `<form id="linkform" class="form-col" novalidate>
      <label class="small muted" for="ln-url">Web address</label><input type="text" id="ln-url" placeholder="https://" value="${esc(prefill?.url ?? '')}" autocomplete="off">
      <label class="small muted" for="ln-title">Title</label><input type="text" id="ln-title" maxlength="250" placeholder="Filled in from the page">
      <p class="small muted" id="ln-site" hidden></p>
      <label class="small muted" for="ln-note">Note (optional)</label><textarea id="ln-note" rows="3" maxlength="20000"></textarea>
      <p class="field-error" id="ln-err" hidden></p>
      <footer><span></span><button class="btn btn-accent" type="submit" id="ln-ok">Save link</button></footer></form>`;
    const url = panel.querySelector('#ln-url') as HTMLInputElement;
    const title = panel.querySelector('#ln-title') as HTMLInputElement;
    let looked = '';
    const look = async () => {
      const u = url.value.trim();
      if (!/^https?:\/\/\S+$/i.test(u) || u === looked) return;
      looked = u;
      const site = panel.querySelector('#ln-site') as HTMLElement;
      site.hidden = false; site.textContent = 'Reading the page…';
      try {
        const p = await api<{ title?: string; site?: string }>('GET', `/api/v2/link-preview?url=${encodeURIComponent(u)}`);
        if (!title.value.trim() && p.title) title.value = p.title;
        site.textContent = p.site ? `From ${p.site}` : ''; site.hidden = !p.site;
      } catch { site.hidden = true; }
    };
    url.addEventListener('change', look);
    url.addEventListener('paste', () => setTimeout(look, 0));
    if (prefill?.url) void look();
    (prefill?.url ? title : url).focus();
    (panel.querySelector('#linkform') as HTMLFormElement).onsubmit = async (ev) => {
      ev.preventDefault();
      const err = panel.querySelector('#ln-err') as HTMLElement;
      let u = url.value.trim();
      if (u && !/^https?:\/\//i.test(u)) u = `https://${u}`;
      if (!/^https?:\/\/\S+\.\S+/i.test(u)) { err.hidden = false; err.textContent = 'Type or paste a web address, like https://talastudio.net.'; url.setAttribute('aria-invalid', 'true'); return; }
      const ok = panel.querySelector('#ln-ok') as HTMLButtonElement; ok.disabled = true;
      try {
        await api('POST', '/api/v2/links', { folder_id: folderId, url: u, title: title.value.trim(), note: (panel.querySelector('#ln-note') as HTMLTextAreaElement).value });
        dlg.close(); notice('Link saved.');
      } catch (x) { err.hidden = false; err.textContent = String(x); ok.disabled = false; }
    };
  } else if (tab === 'text') {
    panel.innerHTML = `<form id="textform" class="form-col" novalidate>
      <label class="small muted" for="tx-title">Title</label><input type="text" id="tx-title" maxlength="250" placeholder="For example: Finish for PA-104">
      <label class="small muted" for="tx-body">Text</label><textarea id="tx-body" rows="10" maxlength="20000">${esc(prefill?.text ?? '')}</textarea>
      <p class="field-error" id="tx-err" hidden></p>
      <footer><span class="small muted">A copy is also kept in Google Drive.</span><button class="btn btn-accent" type="submit" id="tx-ok">Save note</button></footer></form>`;
    (panel.querySelector('#tx-title') as HTMLInputElement).focus();
    (panel.querySelector('#textform') as HTMLFormElement).onsubmit = async (ev) => {
      ev.preventDefault();
      const err = panel.querySelector('#tx-err') as HTMLElement;
      const body = (panel.querySelector('#tx-body') as HTMLTextAreaElement).value;
      let title = (panel.querySelector('#tx-title') as HTMLInputElement).value.trim();
      if (!body.trim() && !title) { err.hidden = false; err.textContent = 'Write something first.'; return; }
      if (!title) title = body.trim().split('\n')[0].slice(0, 80);
      const ok = panel.querySelector('#tx-ok') as HTMLButtonElement; ok.disabled = true;
      try { await api('POST', '/api/v2/notes', { folder_id: folderId, title, body }); dlg.close(); notice('Note saved.'); }
      catch (x) { err.hidden = false; err.textContent = String(x); ok.disabled = false; }
    };
  } else {
    panel.innerHTML = `<div class="form-col">
      <div class="shot-box" id="shotbox">${shot ? `<img src="${shot.url}" alt="Pasted picture">` : `${ICON.photo}<strong>Paste a screenshot</strong><span class="small muted">Press Windows+Shift+S to take one, then Ctrl+V here.</span>`}</div>
      <label class="small muted" for="sh-name">File name</label><input type="text" id="sh-name" value="${esc(shot?.name ?? '')}" ${shot ? '' : 'disabled'}>
      <p class="field-error" id="sh-err" hidden></p>
      <footer><span class="small muted">Goes to ${esc(addTargetLabel())}.</span><button class="btn btn-accent" id="sh-ok" ${shot ? '' : 'disabled'}>Upload</button></footer></div>`;
    (panel.querySelector('#sh-ok') as HTMLButtonElement).onclick = async () => {
      if (!shot) return;
      const err = panel.querySelector('#sh-err') as HTMLElement;
      let name = (panel.querySelector('#sh-name') as HTMLInputElement).value.trim() || shot.name;
      if (!/\.png$/i.test(name)) name += '.png';
      try { await uploadPicture(name, shot.data); URL.revokeObjectURL(shot.url); shot = null; dlg.close(); }
      catch (x) { err.hidden = false; err.textContent = String(x); }
    };
  }
}

function stamp(): string {
  const d = new Date(); const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
}

async function blobToBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

async function uploadPicture(name: string, data: string) {
  const path = await invoke<string>('save_paste', { name, data });
  await send(path, name, target());
}

/** Ctrl+V anywhere in the window: a copied link opens "Add link", text opens "Add text", a picture is uploaded. */
async function onPaste(ev: ClipboardEvent) {
  if (!state?.registered) return;
  const t = ev.target as HTMLElement;
  const addOpen = (document.getElementById('add') as HTMLDialogElement | null)?.open;
  const inField = t.closest('input, textarea, [contenteditable="true"]');
  const cd = ev.clipboardData;
  if (!cd) return;
  const img = [...cd.items].find((i) => i.kind === 'file' && i.type.startsWith('image/'));
  if (img && !inField) {
    ev.preventDefault();
    const file = img.getAsFile();
    if (!file) return;
    const data = await blobToBase64(file);
    const name = `Screenshot ${stamp()}.png`;
    if (addOpen) { shot = { name, data, url: URL.createObjectURL(file) }; openAdd('shot'); return; }
    try { await uploadPicture(name, data); notice(`Pasted picture is being sent as “${name}”.`); } catch (x) { notice(String(x)); }
    return;
  }
  if (inField || addOpen || document.querySelector('dialog[open]')) return;
  const files = [...cd.files];
  if (files.length) return; // copied files from Explorer: use drag and drop or Upload (the paths are not readable here)
  const text = cd.getData('text/plain').trim();
  if (!text) return;
  ev.preventDefault();
  if (/^https?:\/\/\S+$/i.test(text)) openAdd('link', { url: text });
  else openAdd('text', { text });
}

// ---------- events in the list ----------
function rowKey(t: HTMLElement) { return t.closest<HTMLElement>('[data-row]')?.dataset.row; }

function onItemsClick(ev: Event) {
  const t = ev.target as HTMLElement;
  if (t.closest('[data-pick]')) { void choose(); return; }
  if (t.closest('input.pick')) { ev.stopPropagation(); return; }
  const mn = t.closest<HTMLElement>('[data-menu]');
  if (mn) { ev.stopPropagation(); const r = mn.getBoundingClientRect(); openMenu(mn.dataset.menu!, r.right, r.bottom, mn); return; }
  const act = t.closest<HTMLElement>('[data-act]');
  if (act) { ev.stopPropagation(); void doAction(act.dataset.act!, act.dataset.k!); return; }
  const k = rowKey(t);
  if (k) showDetails(k);
}

function onItemsDbl(ev: Event) {
  const t = ev.target as HTMLElement;
  if (t.closest('button, input')) return;
  const k = rowKey(t);
  if (k) void openRow(k);
}

function onItemsChange(ev: Event) {
  const cb = (ev.target as HTMLElement).closest<HTMLInputElement>('input.pick');
  if (!cb) return;
  if (cb.checked) selected.add(cb.dataset.sel!); else selected.delete(cb.dataset.sel!);
  cb.closest('[data-row]')?.classList.toggle('sel', cb.checked);
  renderSelbar();
}

function onItemsContext(ev: MouseEvent) {
  const k = rowKey(ev.target as HTMLElement);
  if (!k) return;
  ev.preventDefault();
  openMenu(k, ev.clientX, ev.clientY, null);
}

function onItemsKey(ev: KeyboardEvent) {
  const row = (ev.target as HTMLElement).closest<HTMLElement>('[data-row]');
  if (!row || ev.target !== row) return;
  const k = row.dataset.row!;
  if (ev.key === 'Enter') { ev.preventDefault(); void openRow(k); return; }
  if (ev.key === ' ') { ev.preventDefault(); showDetails(k); return; }
  if (ev.key === 'F2') { ev.preventDefault(); rename(k); return; }
  if (ev.key === 'Delete') { ev.preventDefault(); void setHidden([k], true); return; }
  if (ev.key === 'ContextMenu' || (ev.shiftKey && ev.key === 'F10')) { ev.preventDefault(); const r = row.getBoundingClientRect(); openMenu(k, r.left + 60, r.bottom, row); return; }
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault();
    const all = [...document.querySelectorAll<HTMLElement>('#items [data-row]')];
    all[Math.max(0, Math.min(all.length - 1, all.indexOf(row) + (ev.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  }
}

function onSideClick(ev: Event) {
  const t = ev.target as HTMLElement;
  const tw = t.closest<HTMLElement>('[data-twist]');
  if (tw) { const id = Number(tw.dataset.twist); if (openF.has(id)) openF.delete(id); else openF.add(id); renderSide(); return; }
  const b = t.closest<HTMLElement>('[data-view], [data-folder]');
  if (!b) return;
  if (b.dataset.view) go({ kind: 'view', id: b.dataset.view as QuickView });
  else { const v = b.dataset.folder!; const id = v ? Number(v) : null; if (id != null) openF.add(id); go({ kind: 'folder', id }); }
}

function onSideContext(ev: MouseEvent) {
  const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-folder]');
  if (!b || !b.dataset.folder) return;
  ev.preventDefault();
  openMenu(`f${b.dataset.folder}`, ev.clientX, ev.clientY, null);
}

function onSelbarClick(ev: Event) {
  const a = (ev.target as HTMLElement).closest<HTMLElement>('[data-sact]')?.dataset.sact;
  if (!a) return;
  const keys = [...selected];
  if (a === 'download') { keys.map(entryOf).forEach((e) => e && e.type === 'file' && downloadEntry(e)); selected.clear(); renderItems(); }
  if (a === 'move') openMove(keys);
  if (a === 'hide') void setHidden(keys, true);
  if (a === 'restore') void setHidden(keys, false);
  if (a === 'clear') { selected.clear(); renderItems(); }
}

// ---------- menu (⋮ button and right click) ----------
let menuKey: string | null = null;
let menuReturn: HTMLElement | null = null;
function openMenu(k: string, x: number, y: number, from: HTMLElement | null) {
  const m = document.getElementById('menu');
  const e = entryOf(k), f = folderOf(k);
  if (!m || (!e && !f)) return;
  menuKey = k; menuReturn = from;
  const items: ([string, string] | null)[] = [];
  if (f) {
    if (f.hidden) items.push(['restore', 'Restore']);
    else items.push(['open', 'Open'], ['newfolder', 'New folder inside'], null, ['rename', 'Rename'], ['move', 'Move to…'], ['hide', 'Hide']);
  } else if (e) {
    if (e.hidden) items.push(['details', 'Details'], ['restore', 'Restore']);
    else {
      if (e.type === 'file') {
        items.push(['open', 'Open']);
        if (pathOf(e)) items.push(['reveal', 'Show in folder']); else items.push(['download', 'Download']);
        if (latestDone(e)?.link) items.push(['drive', 'Open in Google Drive']);
      } else if (e.type === 'link') items.push(['open', 'Open link'], ['copy', 'Copy link']);
      else items.push(['open', 'Open note'], ['copy', 'Copy text']);
      items.push(['details', 'Details'], null, ['rename', 'Rename'], ['move', 'Move to…'], ['hide', 'Hide']);
    }
  }
  items.push(null, ['select', selected.has(k) ? 'Unselect' : 'Select']);
  m.innerHTML = items.map((it) => (it ? `<button role="menuitem" data-mact="${it[0]}">${esc(it[1])}</button>` : '<hr>')).join('');
  m.hidden = false;
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(x - (from ? w : 0), window.innerWidth - w - 8))}px`;
  m.style.top = `${Math.max(8, Math.min(y + 4, window.innerHeight - h - 8))}px`;
  (m.querySelector('button') as HTMLElement | null)?.focus();
  m.onkeydown = (ev) => {
    const bs = [...m.querySelectorAll<HTMLElement>('button')];
    const i = bs.indexOf(document.activeElement as HTMLElement);
    if (ev.key === 'ArrowDown') { ev.preventDefault(); bs[(i + 1) % bs.length].focus(); }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); bs[(i - 1 + bs.length) % bs.length].focus(); }
    if (ev.key === 'Tab') closeMenu();
  };
}
function closeMenu() {
  const m = document.getElementById('menu');
  if (!m || m.hidden) return;
  m.hidden = true; menuKey = null;
  menuReturn?.focus(); menuReturn = null;
}
function onMenuClick(ev: Event) {
  const a = (ev.target as HTMLElement).closest<HTMLElement>('[data-mact]')?.dataset.mact;
  const k = menuKey;
  closeMenu();
  if (a && k) void doAction(a, k);
}

// ---------- toast ----------
let toastTimer = 0;
let undoKeys: string[] | null = null;
function notice(msg: string, undo?: string[]) {
  const el = document.getElementById('toast');
  if (!el) return;
  undoKeys = undo ?? null;
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button class="btn btn-sm" data-undo>Undo</button>' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { el.hidden = true; undoKeys = null; }, undo ? 8000 : 4000);
}
function onToastClick(ev: Event) {
  if (!(ev.target as HTMLElement).closest('[data-undo]') || !undoKeys) return;
  const keys = undoKeys;
  document.getElementById('toast')!.hidden = true;
  void setHidden(keys, false);
}

function renderMiniSum() {
  const el = document.getElementById('minisum');
  if (!el) return;
  const active = [...jobs.values()].filter((j) => ['hashing', 'starting', 'uploading'].includes(j.state)).length;
  const fresh = entries.filter((e) => visible(e) && status(e)?.unseen).length;
  el.textContent = [active ? `${active} uploading` : 'No uploads running', fresh ? `${fresh} new` : ''].filter(Boolean).join(' · ');
}

async function onJobsClick(ev: Event) {
  const t = ev.target as HTMLElement;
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
    } catch (x) { s.textContent = 'Failed, try again'; s.title = String(x); }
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
  await w.setSize(mini ? new LogicalSize(380, 250) : new LogicalSize(fullSize?.w ?? 1100, fullSize?.h ?? 760));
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
      <span class="small muted">This name shows next to everything this PC sent, including earlier files.</span>
    </fieldset>
    <fieldset><legend>Windows notifications</legend>
      ${[['all', 'Everything others send'], ['downloaded', 'Only newer copies of files I downloaded'], ['off', 'Off']].map(([v, l]) =>
        `<label class="opt"><input type="radio" name="notify" value="${v}" ${state.notify === v ? 'checked' : ''}> ${l}</label>`).join('')}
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
    catch (x) { err.hidden = false; err.textContent = String(x); b.textContent = 'Save'; }
    b.disabled = false;
  };
  dlg.querySelectorAll<HTMLInputElement>('input[name="notify"]').forEach((r) => (r.onchange = async () => { state = await invoke<AppState>('set_notify', { mode: r.value }); }));
  (document.getElementById('autostart') as HTMLInputElement).onchange = async (ev) => {
    const on = (ev.target as HTMLInputElement).checked;
    await (on ? autostartOn() : autostartOff()).catch(() => undefined);
  };
  document.getElementById('updbtn')!.onclick = async () => {
    const b = document.getElementById('updbtn') as HTMLButtonElement;
    b.disabled = true; b.textContent = 'Checking…';
    try {
      const v = await invoke<string | null>('check_update');
      b.textContent = v ? `Installing ${v}…` : 'Up to date';
    } catch (x) { b.textContent = 'Check failed'; b.title = String(x); }
    b.disabled = false;
  };
}

// ---------- start ----------
function setFolders(list: Folder[]) {
  folders = list;
  fById = new Map(list.map((f) => [f.id, f]));
  if (loc.kind === 'folder' && loc.id != null && !fById.has(loc.id)) loc = { kind: 'folder', id: null };
}

async function startMain() {
  shell();
  setFolders(await invoke<Folder[]>('folders'));
  entries = await invoke<Entry[]>('items');
  for (const j of await invoke<Job[]>('upload_list')) jobs.set(j.local_id, j);
  renderItems();
  renderJobs();
}

async function main() {
  state = await invoke<AppState>('get_state');
  for (const id of state.seen ?? []) seen.add(id);

  await listen<Folder[]>('folders', (e) => { setFolders(e.payload); renderItems(); });
  await listen<Entry[]>('items', (e) => { entries = e.payload; renderItems(); });
  await listen<Job>('upload', (e) => { jobs.set(e.payload.local_id, e.payload); renderJobs(); });
  await listen<{ version_id: string; bytes: number; total: number; path?: string }>('download', (e) => {
    const d = downloads.get(e.payload.version_id);
    if (d && !d.path) { d.bytes = e.payload.bytes; d.total = e.payload.total; renderItems(); }
  });
  await listen<boolean>('online', (e) => { online = e.payload; renderWho(); });
  await listen<string[]>('files-dropped', (e) => { if (state.registered) void addFiles(e.payload, target()); });
  await listen('pick-files', () => { if (state.registered) void choose(); });
  await listen('settings-changed', async () => { state = await invoke<AppState>('get_state'); renderWho(); });
  await listen<string>('focus-version', (e) => {
    seen.add(e.payload);
    const it = entries.find((x) => x.versions.some((v) => v.id === e.payload));
    if (it) {
      focusKey = keyE(it);
      current = focusKey;
      go({ kind: 'view', id: 'recent' });
      document.querySelector(`[data-row="${focusKey}"]`)?.scrollIntoView({ block: 'center' });
    }
    setTimeout(() => { focusKey = null; renderItems(); }, 4000);
  });

  await getCurrentWebview().onDragDropEvent((e) => {
    if (!state.registered) return;
    if (e.payload.type === 'enter' || e.payload.type === 'over') { veil.hidden = false; veil.firstElementChild!.textContent = `Drop to send to ${addTargetLabel()}`; }
    else if (e.payload.type === 'leave') veil.hidden = true;
    else if (e.payload.type === 'drop') { veil.hidden = true; void addFiles(e.payload.paths, target()); }
  });

  setInterval(() => { if (state.registered && !editingNote) renderItems(); }, 60_000); // keep "5 min ago" fresh

  if (state.registered) await startMain();
  else renderWelcome();
}

void main();
