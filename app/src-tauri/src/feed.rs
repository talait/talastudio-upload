//! The shared history: reads /api/v2/feed (folders + entries), keeps the merged list, sends it to the window, drives the notifications for other
//! people's uploads and the tray icon colour.
//!
//! How often (owner decision 8 Dec 2026, replaces the once-a-day check of 1 Dec): every 2 minutes during working hours
//! (Monday–Saturday 07:00–19:00 WIB), every 20 seconds while someone's upload is running (so the progress notification
//! moves), and once an hour outside working hours. About 3,000 requests a day for 7 PCs. Polling every 5 seconds day and
//! night used ~89,000 of the account's 100,000 Workers requests per day (Workers Free plan), so do not go back near that.
//! The list is also read when the window is brought to the front and after this PC finishes an upload (at most once per
//! 30 seconds).

use crate::{api, config, toast, tray, uploads};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
pub struct FeedState {
    pub items: BTreeMap<i64, Value>,
    folders: Vec<Value>,
    folders_json: String,
    since: Option<String>,
    initialized: bool,
    /// version id → last progress percent shown (-1 = finished notification shown)
    toasts: HashMap<String, i64>,
}

pub struct Feed(pub Mutex<FeedState>);

/// Background check intervals, and the shortest gap between two reads asked for by the window or an upload.
const WORK: Duration = Duration::from_secs(120);
const BUSY: Duration = Duration::from_secs(20);
const OFF_HOURS: Duration = Duration::from_secs(3600);
const MIN_GAP: Duration = Duration::from_secs(30);

/// Monday–Saturday 07:00–19:00 in WIB (UTC+7; Indonesia has no daylight saving).
fn working_hours() -> bool {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) + 7 * 3600;
    let hour = (secs / 3600) % 24;
    let weekday = (secs / 86_400 + 4) % 7; // 1 Jan 1970 was a Thursday; 0 = Sunday
    weekday != 0 && (7..19).contains(&hour)
}

/// Wait before the next background read: fast while an upload is running, every 2 minutes at work, hourly otherwise.
fn next_wait(busy: bool) -> Duration {
    if busy {
        BUSY
    } else if working_hours() {
        WORK
    } else {
        OFF_HOURS
    }
}

fn poke_signal() -> &'static Notify {
    static P: OnceLock<Notify> = OnceLock::new();
    P.get_or_init(Notify::new)
}

/// Read the feed soon (window brought to the front, own upload finished, registered or renamed).
pub fn poke() {
    poke_signal().notify_one();
}

fn now_flag() -> &'static std::sync::atomic::AtomicBool {
    static F: OnceLock<std::sync::atomic::AtomicBool> = OnceLock::new();
    F.get_or_init(|| std::sync::atomic::AtomicBool::new(false))
}

/// Read the feed right away, without the 30-second gap: after a change made in this window (new folder, link, note,
/// rename, move, hide), so the person sees it at once.
pub fn poke_now() {
    now_flag().store(true, std::sync::atomic::Ordering::SeqCst);
    poke_signal().notify_one();
}

pub fn kind_label(k: &str) -> &'static str {
    match k {
        "render" => "render",
        "drawing" => "drawing",
        "model" => "3D model",
        _ => "file",
    }
}

pub fn mb(b: f64) -> String {
    if b >= 1_048_576.0 {
        format!("{:.1} MB", b / 1_048_576.0)
    } else {
        format!("{:.0} KB", (b / 1024.0).max(1.0))
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("")
}
fn n(v: &Value, k: &str) -> f64 {
    v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0)
}

pub fn folders(app: &AppHandle) -> Vec<Value> {
    app.state::<Feed>().0.lock().unwrap().folders.clone()
}

fn hidden(item: &Value) -> bool {
    item.get("hidden").and_then(|x| x.as_bool()).unwrap_or(false)
}

pub fn snapshot(app: &AppHandle) -> Vec<Value> {
    let st = app.state::<Feed>();
    let g = st.0.lock().unwrap();
    let mut v: Vec<Value> = g.items.values().cloned().collect();
    v.sort_by(|a, b| s(b, "updated_at").cmp(s(a, "updated_at")));
    v
}

/// Item has something this PC has not downloaded yet (newest done version made by someone else).
pub fn is_new_for(item: &Value, me: &str) -> bool {
    if hidden(item) {
        return false;
    }
    let versions = item.get("versions").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let latest = versions.iter().find(|v| s(v, "status") == "done");
    match latest {
        None => false,
        Some(v) => {
            if s(v, "device_id") == me {
                return false;
            }
            !v.get("downloads").and_then(|d| d.as_array()).map(|d| d.iter().any(|x| s(x, "device_id") == me)).unwrap_or(false)
        }
    }
}

fn downloaded_any(item: &Value, me: &str) -> bool {
    item.get("versions").and_then(|v| v.as_array()).map(|vs| {
        vs.iter().any(|v| {
            s(v, "device_id") == me
                || v.get("downloads").and_then(|d| d.as_array()).map(|d| d.iter().any(|x| s(x, "device_id") == me)).unwrap_or(false)
        })
    }).unwrap_or(false)
}

/// New for the red number: not downloaded (is_new_for) and the newest version not seen on this PC yet.
fn is_unseen_for(item: &Value, me: &str, seen: &[String]) -> bool {
    if !is_new_for(item, me) {
        return false;
    }
    let latest = item.get("versions").and_then(|v| v.as_array()).and_then(|vs| vs.iter().find(|v| s(v, "status") == "done").cloned());
    latest.map(|v| !seen.iter().any(|x| x == s(&v, "id"))).unwrap_or(false)
}

pub fn refresh_tray(app: &AppHandle) {
    let cfg = config::get(app);
    let me = cfg.device_id.clone().unwrap_or_default();
    let items = snapshot(app);
    let others_busy = items.iter().any(|i| {
        i.get("versions").and_then(|v| v.as_array()).map(|vs| vs.iter().any(|v| s(v, "status") == "uploading" && s(v, "device_id") != me)).unwrap_or(false)
    });
    let new_count = items.iter().filter(|i| is_unseen_for(i, &me, &cfg.seen)).count();
    let (mine_busy, mine_failed) = uploads::status(app);
    let state = if mine_failed {
        tray::Status::Error
    } else if mine_busy || others_busy {
        tray::Status::Busy
    } else if new_count > 0 {
        tray::Status::New
    } else {
        tray::Status::Idle
    };
    tray::set(app, state, new_count);
}

fn notify(app: &AppHandle, item: &Value, v: &Value, me: &str) {
    let cfg = config::get(app);
    let id = s(v, "id").to_string();
    let status = s(v, "status");
    let st = app.state::<Feed>();
    let shown = st.0.lock().unwrap().toasts.get(&id).copied();

    let muted = cfg.notify == "off"
        || cfg.paused_until > config::now_secs()
        || (cfg.notify == "downloaded" && !downloaded_any(item, me));

    let who = s(v, "by");
    let what = if s(item, "name").is_empty() { s(v, "original_name").to_string() } else { s(item, "name").to_string() };
    let earlier = item.get("versions").and_then(|x| x.as_array()).map(|vs| vs.iter().any(|x| s(x, "status") == "done" && s(x, "id") != id)).unwrap_or(false);
    let size = n(v, "size").max(1.0);
    let done_bytes = n(v, "progress");
    let pct = ((done_bytes / size) * 100.0).floor() as i64;
    match status {
        "uploading" => {
            if muted {
                return;
            }
            let vs = format!("{} of {}", mb(done_bytes), mb(size));
            let p = toast::Progress { title: &what, status: "Uploading…", value: done_bytes / size, value_string: &vs };
            match shown {
                None => {
                    toast::progress_show(&id, &format!("{who} is uploading {what}"), &mb(size), &p);
                    st.0.lock().unwrap().toasts.insert(id, pct);
                }
                Some(last) if last >= 0 && pct > last => {
                    toast::progress_update(&id, &p);
                    st.0.lock().unwrap().toasts.insert(id, pct);
                }
                _ => {}
            }
        }
        "done" => {
            if shown == Some(-1) {
                return;
            }
            if !muted {
                let note = s(v, "note");
                let line = if note.is_empty() { mb(size) } else { note.to_string() };
                toast::done(&id, &format!("{who} {} {what}", if earlier { "updated" } else { "uploaded" }), &line, true);
            } else if shown.is_some() {
                toast::remove(&id);
            }
            st.0.lock().unwrap().toasts.insert(id, -1);
        }
        _ => {
            if shown.is_some() {
                toast::remove(&id);
                st.0.lock().unwrap().toasts.remove(&id);
            }
        }
    }
}

/// Ok((an upload is running somewhere, this read brought changes)).
async fn poll_once(app: &AppHandle) -> Result<(bool, bool), String> {
    let since = app.state::<Feed>().0.lock().unwrap().since.clone();
    let path = match &since {
        Some(t) => format!("/api/v2/feed?since={}", t.replace('+', "%2B").replace(':', "%3A")),
        None => "/api/v2/feed".to_string(),
    };
    let res: Value = api::get(app, &path).await?;
    let me = s(&res, "device_id").to_string();
    let changed: Vec<Value> = res.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut folders_changed = false;
    let first;
    {
        let st = app.state::<Feed>();
        let mut g = st.0.lock().unwrap();
        first = !g.initialized;
        for it in &changed {
            if let Some(id) = it.get("id").and_then(|x| x.as_i64()) {
                g.items.insert(id, it.clone());
            }
        }
        g.since = res.get("server_time").and_then(|x| x.as_str()).map(String::from);
        if let Some(f) = res.get("folders").and_then(|x| x.as_array()) {
            let j = serde_json::to_string(f).unwrap_or_default();
            if j != g.folders_json {
                g.folders = f.clone();
                g.folders_json = j;
                folders_changed = true;
            }
        }
        if first {
            // what was already there when the app opened does not pop up; only what happens from now on
            for it in &changed {
                g.toasts.insert(format!("e{}", it.get("id").and_then(|x| x.as_i64()).unwrap_or(0)), -1);
                for v in it.get("versions").and_then(|x| x.as_array()).cloned().unwrap_or_default() {
                    let st = s(&v, "status");
                    if st == "done" || st == "uploading" {
                        g.toasts.insert(s(&v, "id").to_string(), -1);
                    }
                }
            }
            g.initialized = true;
        }
    }
    if !first {
        for it in &changed {
            if hidden(it) {
                continue;
            }
            let t = s(it, "type");
            if t == "link" || t == "note" {
                let key = format!("e{}", it.get("id").and_then(|x| x.as_i64()).unwrap_or(0));
                let st = app.state::<Feed>();
                let fresh = st.0.lock().unwrap().toasts.insert(key, -1).is_none();
                let cfg = config::get(app);
                let muted = cfg.notify != "all" || cfg.paused_until > config::now_secs();
                if fresh && s(it, "by_id") != me && !muted {
                    let what = if t == "link" { "added a link" } else { "added a note" };
                    toast::simple(&format!("{} {what}", s(it, "by")), s(it, "name"));
                }
                continue;
            }
            for v in it.get("versions").and_then(|x| x.as_array()).cloned().unwrap_or_default() {
                if s(&v, "device_id") != me {
                    notify(app, it, &v, &me);
                }
            }
        }
    }
    let busy = snapshot(app).iter().any(|i| {
        i.get("versions").and_then(|v| v.as_array()).map(|vs| vs.iter().any(|v| s(v, "status") == "uploading")).unwrap_or(false)
    });
    if first || folders_changed {
        let _ = app.emit("folders", folders(app));
    }
    if first || !changed.is_empty() {
        let _ = app.emit("items", snapshot(app));
    }
    refresh_tray(app);
    Ok((busy, !changed.is_empty()))
}

/// Forget the cursor so the next poll reloads everything (after registering or renaming).
pub fn reset(app: &AppHandle) {
    {
        let st = app.state::<Feed>();
        let mut g = st.0.lock().unwrap();
        g.since = None;
        g.items.clear();
        g.folders_json.clear();
    }
    poke();
}

pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut failures = 0u32;
        let mut last: Option<Instant> = None;
        // fast reads only while the running upload keeps moving: an upload stuck at "uploading" (PC switched off; the server
        // marks it failed after 30 minutes) would otherwise keep every PC reading every 20 seconds
        let mut last_change: Option<Instant> = None;
        loop {
            let wait = if config::get(&app).token.is_none() {
                Duration::from_secs(2) // not registered yet: checks the local config only, no request
            } else {
                last = Some(Instant::now());
                match poll_once(&app).await {
                    Ok((busy, changed)) => {
                        if failures > 0 {
                            let _ = app.emit("online", true);
                        }
                        failures = 0;
                        if changed {
                            last_change = Some(Instant::now());
                        }
                        let moving = last_change.map(|t| t.elapsed() < Duration::from_secs(180)).unwrap_or(false);
                        next_wait(busy && moving)
                    }
                    Err(e) => {
                        failures += 1;
                        let _ = app.emit("online", false);
                        if failures == 1 {
                            eprintln!("feed: {e}");
                        }
                        // offline or over quota: try again later, never faster than every few minutes after the first tries
                        Duration::from_secs((60 * failures as u64).min(30 * 60))
                    }
                }
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = poke_signal().notified() => {
                    if now_flag().swap(false, std::sync::atomic::Ordering::SeqCst) {
                        continue;
                    }
                    if let Some(t) = last {
                        let gap = t.elapsed();
                        if gap < MIN_GAP {
                            tokio::time::sleep(MIN_GAP - gap).await;
                        }
                    }
                }
            }
        }
    });
}
