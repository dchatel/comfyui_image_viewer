mod thumbs;

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use tauri_plugin_window_state::StateFlags;

const MEDIA: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "mp4", "webm", "mov"];

// Watcher of the folder currently shown; replaced on each open_path.
#[derive(Default)]
struct DirWatcher(Mutex<Option<RecommendedWatcher>>);

// Update found by check_update, installed on request.
#[derive(Default)]
struct PendingUpdate(Mutex<Option<Update>>);

#[derive(Serialize)]
struct Entry {
    name: String,
    mtime: u64,
}

#[derive(Serialize)]
struct Folder {
    dir: String,
    file: Option<String>,
    entries: Vec<Entry>,
    marks: Vec<String>,
}

fn is_media(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| MEDIA.contains(&e.to_ascii_lowercase().as_str()))
}

fn list(dir: &Path) -> Result<Vec<Entry>, String> {
    let mut out = Vec::new();
    // On Windows the entry metadata comes with the directory listing, so dates cost nothing extra.
    for e in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let Ok(m) = e.metadata() else { continue };
        if !m.is_file() || !is_media(&e.path()) {
            continue;
        }
        let mtime = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
        out.push(Entry { name: e.file_name().to_string_lossy().into_owned(), mtime });
    }
    Ok(out)
}

// Marks survive a crash: they are stored per folder until trashed.
fn marks_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("marks.json"))
}

fn load_marks(app: &AppHandle) -> HashMap<String, Vec<String>> {
    marks_path(app)
        .ok()
        .and_then(|p| fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

#[tauri::command]
fn set_marks(app: AppHandle, dir: String, names: Vec<String>) -> Result<(), String> {
    let mut all = load_marks(&app);
    if names.is_empty() {
        all.remove(&dir);
    } else {
        all.insert(dir, names);
    }
    let path = marks_path(&app)?;
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(path, serde_json::to_vec(&all).unwrap()).map_err(|e| e.to_string())
}

// View settings (sort, filter, thumbnails). Stored here rather than in localStorage, which
// WebView2 may not flush before the window is destroyed.
fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("settings.json"))
}

#[tauri::command]
fn load_settings(app: AppHandle) -> serde_json::Value {
    settings_path(&app)
        .ok()
        .and_then(|p| fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: serde_json::Value) -> Result<(), String> {
    let path = settings_path(&app)?;
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(path, serde_json::to_vec(&settings).unwrap()).map_err(|e| e.to_string())
}

#[tauri::command]
fn trash_marks(app: AppHandle, dir: String, names: Vec<String>) -> Result<(), String> {
    let paths: Vec<PathBuf> = names.iter().map(|n| Path::new(&dir).join(n)).filter(|p| p.exists()).collect();
    if !paths.is_empty() {
        trash::delete_all(&paths).map_err(|e| e.to_string())?;
    }
    set_marks(app, dir, Vec::new())
}

#[tauri::command]
fn open_path(app: AppHandle, watcher: State<DirWatcher>, path: String) -> Result<Folder, String> {
    let p = PathBuf::from(&path);
    let (dir, file) = if p.is_dir() {
        (p, None)
    } else {
        let dir = p.parent().ok_or("No parent folder")?.to_path_buf();
        (dir, p.file_name().map(|n| n.to_string_lossy().into_owned()))
    };
    let entries = list(&dir)?;
    let emitter = app.clone();
    let mut w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if res.is_ok() {
            let _ = emitter.emit("dir-changed", ());
        }
    })
    .map_err(|e| e.to_string())?;
    w.watch(&dir, RecursiveMode::NonRecursive).map_err(|e| e.to_string())?;
    *watcher.0.lock().unwrap() = Some(w);
    let dir = dir.to_string_lossy().into_owned();
    let marks = load_marks(&app).remove(&dir).unwrap_or_default();
    Ok(Folder { dir, file, entries, marks })
}

#[tauri::command]
fn list_dir(dir: String) -> Result<Vec<Entry>, String> {
    list(Path::new(&dir))
}

#[tauri::command]
fn read_file(path: String) -> Result<tauri::ipc::Response, String> {
    fs::read(path).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
fn startup_path() -> Option<String> {
    std::env::args().nth(1)
}

#[tauri::command]
async fn pick_file(app: AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .add_filter("Images and videos", MEDIA)
        .blocking_pick_file()
        .and_then(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
}

// Returns the version of a newer release, if any (latest.json of the GitHub releases, signature-checked).
#[tauri::command]
async fn check_update(app: AppHandle, pending: State<'_, PendingUpdate>) -> Result<Option<String>, String> {
    let update = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
    let version = update.as_ref().map(|u| u.version.clone());
    *pending.0.lock().unwrap() = update;
    Ok(version)
}

#[tauri::command]
async fn install_update(app: AppHandle, pending: State<'_, PendingUpdate>) -> Result<(), String> {
    let update = pending.0.lock().unwrap().take().ok_or("No update available")?;
    update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    app.restart();
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Reopens on the screen, position and maximized state of the last close. The window starts
        // hidden so it does not flash on the default screen first.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::VISIBLE)
                .build(),
        )
        .manage(DirWatcher::default())
        .manage(PendingUpdate::default())
        // thumb://localhost/<url-encoded path> (http://thumb.localhost/... on Windows)
        .register_asynchronous_uri_scheme_protocol("thumb", |_ctx, request, responder| {
            let path = thumbs::percent_decode(request.uri().path().trim_start_matches('/'));
            std::thread::spawn(move || {
                let response = match thumbs::thumbnail(&path) {
                    // The URL carries the file's mtime, so a cached thumbnail never goes stale.
                    Ok(bmp) => tauri::http::Response::builder()
                        .header("Content-Type", "image/bmp")
                        .header("Cache-Control", "max-age=31536000, immutable")
                        .body(bmp),
                    Err(_) => tauri::http::Response::builder().status(404).body(Vec::new()),
                };
                responder.respond(response.unwrap());
            });
        })
        .invoke_handler(tauri::generate_handler![open_path, list_dir, set_marks, load_settings, save_settings, trash_marks, read_file, startup_path, pick_file, check_update, install_update])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
