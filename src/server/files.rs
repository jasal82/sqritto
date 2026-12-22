//! Dateizugriff innerhalb eines Dokuments.

use std::path::Path as FsPath;

use axum::Json;
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::multipart::MultipartError;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json_, json};

use super::api::doc;
use super::{ApiError, ApiResult, AppState, Client, not_found};
use crate::i18n::pick;
use crate::project::safe_join;

/// Größter Upload (alle Dateien einer Anfrage zusammen).
pub const MAX_UPLOAD: usize = 256 * 1024 * 1024;

/// Stand einer Datei beim Lesen und beim Speichern. Bewusst kein `ETag`:
/// Reverse-Proxys verändern ihn, wenn sie Antworten komprimieren.
const VERSION_HEADER: &str = "x-sqritto-version";

fn version(data: &[u8]) -> String {
    blake3::hash(data).to_hex()[..32].to_string()
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/documents/{id}/tree", get(tree))
        .route("/documents/{id}/file", get(read_file).put(write_file))
        .route("/documents/{id}/raw/{*path}", get(raw))
        .route("/documents/{id}/files", post(file_op))
        .route("/documents/{id}/upload", post(upload).layer(DefaultBodyLimit::max(MAX_UPLOAD)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Node {
    name: String,
    path: String,
    kind: &'static str,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<Node>>,
}

fn hidden(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules" || name == "target"
}

fn build_tree(root: &FsPath, dir: &FsPath, depth: usize) -> Vec<Node> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by(|a, b| {
        let ad = a.path().is_dir();
        let bd = b.path().is_dir();
        bd.cmp(&ad).then_with(|| a.file_name().to_string_lossy().to_lowercase().cmp(&b.file_name().to_string_lossy().to_lowercase()))
    });
    for e in entries {
        let name = e.file_name().to_string_lossy().to_string();
        if hidden(&name) && name != ".gitignore" {
            continue;
        }
        let p = e.path();
        let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
        if p.is_dir() {
            let children = if depth < 8 { build_tree(root, &p, depth + 1) } else { vec![] };
            out.push(Node { name, path: rel, kind: "dir", size: 0, children: Some(children) });
        } else {
            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(Node { name, path: rel, kind: "file", size, children: None });
        }
    }
    out
}

async fn tree(State(s): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Json_>> {
    let d = doc(&s, &id)?;
    let root = d.root.clone();
    let nodes = tokio::task::spawn_blocking(move || build_tree(&root, &root, 0)).await.unwrap_or_default();
    Ok(Json(json!(nodes)))
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

fn resolve(s: &AppState, id: &str, rel: &str) -> ApiResult<(std::sync::Arc<crate::project::Document>, std::path::PathBuf)> {
    let d = doc(s, id)?;
    let rel_norm = rel.replace('\\', "/");
    if rel_norm.split('/').any(|seg| seg == ".git") {
        return Err(ApiError(StatusCode::FORBIDDEN, tr!("Zugriff verweigert", "Access denied")));
    }
    let p = safe_join(&d.root, &rel_norm).ok_or_else(|| ApiError(StatusCode::BAD_REQUEST, tr!("Ungültiger Pfad", "Invalid path")))?;
    Ok((d, p))
}

/// Pfad relativ zum Dokumentordner, wie ihn auch die Beobachtung meldet.
fn relative(d: &crate::project::Document, p: &FsPath) -> String {
    p.strip_prefix(&d.root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

async fn read_file(State(s): State<AppState>, Path(id): Path<String>, Query(q): Query<PathQuery>) -> ApiResult<Response> {
    let (_, p) = resolve(&s, &id, &q.path)?;
    let data = tokio::fs::read(&p).await.map_err(|_| not_found(pick("Die Datei", "File")))?;
    let version = version(&data);
    match String::from_utf8(data) {
        Ok(text) => {
            let mut res = ([(header::CONTENT_TYPE, "text/plain; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], text).into_response();
            res.headers_mut().insert(VERSION_HEADER, version.parse().unwrap());
            Ok(res)
        }
        Err(_) => Err(ApiError(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            tr!("Binärdatei kann nicht als Text geöffnet werden.", "Binary files cannot be opened as text."),
        )),
    }
}

/// Speichert eine Textdatei. Nennt die Anfrage den Stand, auf dem sie beruht
/// (`X-Sqritto-Version`), wird nur geschrieben, wenn er noch aktuell ist –
/// sonst überschriebe sie die Änderungen anderer (409).
async fn write_file(
    State(s): State<AppState>,
    client: Client,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Json_>> {
    let (d, p) = resolve(&s, &id, &q.path)?;
    let base = headers.get(VERSION_HEADER).and_then(|v| v.to_str().ok()).map(str::to_string);
    tokio::task::spawn_blocking(move || {
        let new = version(&body);
        {
            let _lock = s.write_lock.lock();
            if let Some(base) = base {
                let current = match std::fs::read(&p) {
                    Ok(data) => Some(version(&data)),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                    Err(e) => return Err(e.into()),
                };
                if current.as_ref() != Some(&base) && current.as_ref() != Some(&new) {
                    return Err(ApiError(
                        StatusCode::CONFLICT,
                        tr!("Die Datei wurde inzwischen an anderer Stelle geändert.", "The file has been changed elsewhere in the meantime."),
                    ));
                }
            }
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent)?;
            }
            s.watcher.note_write(&p);
            std::fs::write(&p, &body)?;
        }
        s.watcher.announce(&id, vec![relative(&d, &p)], &client.0);
        Ok(Json(json!({ "ok": true, "size": body.len(), "version": new })))
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}

async fn raw(State(s): State<AppState>, Path((id, path)): Path<(String, String)>) -> ApiResult<Response> {
    let (_, p) = resolve(&s, &id, &path)?;
    let data = tokio::fs::read(&p).await.map_err(|_| not_found(pick("Die Datei", "File")))?;
    let mime = mime_guess::from_path(&p).first_or_octet_stream();
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CACHE_CONTROL, "no-cache")
        .header("Content-Security-Policy", "sandbox")
        .body(Body::from(data))
        .unwrap())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum FileOp {
    Create {
        path: String,
        #[serde(default)]
        content: String,
    },
    Mkdir {
        path: String,
    },
    Rename {
        path: String,
        to: String,
    },
    Delete {
        path: String,
    },
}

async fn file_op(State(s): State<AppState>, client: Client, Path(id): Path<String>, Json(op): Json<FileOp>) -> ApiResult<Json<Json_>> {
    let d = doc(&s, &id)?;
    let mut changed = Vec::new();
    let lock = s.write_lock.lock();
    match op {
        FileOp::Create { path, content } => {
            let (_, p) = resolve(&s, &id, &path)?;
            if p.exists() {
                return Err(ApiError(StatusCode::CONFLICT, tr!("Eine Datei mit diesem Namen existiert bereits.", "A file with this name already exists.")));
            }
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent)?;
            }
            s.watcher.note_write(&p);
            std::fs::write(&p, content)?;
            changed.push(relative(&d, &p));
        }
        FileOp::Mkdir { path } => {
            let (_, p) = resolve(&s, &id, &path)?;
            std::fs::create_dir_all(&p)?;
        }
        FileOp::Rename { path, to } => {
            let (_, from) = resolve(&s, &id, &path)?;
            let (_, dest) = resolve(&s, &id, &to)?;
            if dest.exists() {
                return Err(ApiError(StatusCode::CONFLICT, tr!("Das Ziel existiert bereits.", "The target already exists.")));
            }
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            s.watcher.note_write(&from);
            s.watcher.note_write(&dest);
            std::fs::rename(&from, &dest)?;
            changed.extend([relative(&d, &from), relative(&d, &dest)]);
        }
        FileOp::Delete { path } => {
            let (_, p) = resolve(&s, &id, &path)?;
            if p == crate::manifest::manifest_path(&d.root) {
                return Err(ApiError(
                    StatusCode::BAD_REQUEST,
                    tr!("Die Projektdatei sqritto.toml kann nicht gelöscht werden.", "The project file sqritto.toml cannot be deleted."),
                ));
            }
            s.watcher.note_write(&p);
            if p.is_dir() {
                trash::delete(&p).or_else(|_| std::fs::remove_dir_all(&p).map_err(|e| trash::Error::Unknown { description: e.to_string() }))
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
            } else {
                trash::delete(&p).or_else(|_| std::fs::remove_file(&p).map_err(|e| trash::Error::Unknown { description: e.to_string() }))
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
            }
            changed.push(relative(&d, &p));
        }
    }
    drop(lock);
    if !changed.is_empty() {
        s.watcher.announce(&id, changed, &client.0);
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct UploadQuery {
    #[serde(default = "default_dir")]
    dir: String,
}

fn default_dir() -> String {
    "assets".into()
}

fn upload_error(e: MultipartError) -> ApiError {
    let status = e.status();
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        let max = MAX_UPLOAD / (1024 * 1024);
        return ApiError(status, tr!("Der Upload ist zu groß (höchstens {max} MB).", "The upload is too large ({max} MB at most)."));
    }
    ApiError(status, e.body_text())
}

async fn upload(
    State(s): State<AppState>,
    client: Client,
    Path(id): Path<String>,
    Query(q): Query<UploadQuery>,
    mut mp: Multipart,
) -> ApiResult<Json<Json_>> {
    let mut saved = Vec::new();
    while let Some(field) = mp.next_field().await.map_err(upload_error)? {
        let name = field.file_name().map(sanitize).unwrap_or_else(|| pick("datei", "file").into());
        let data = field.bytes().await.map_err(upload_error)?;
        let _lock = s.write_lock.lock();
        let dir = q.dir.trim_matches('/');
        let (d, mut p) = resolve(&s, &id, &format!("{dir}/{name}"))?;
        // Bei Namenskonflikt nummerieren.
        let stem = p.file_stem().map(|x| x.to_string_lossy().to_string()).unwrap_or_default();
        let ext = p.extension().map(|x| format!(".{}", x.to_string_lossy())).unwrap_or_default();
        let mut n = 2;
        while p.exists() {
            p.set_file_name(format!("{stem}-{n}{ext}"));
            n += 1;
        }
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent)?;
        }
        s.watcher.note_write(&p);
        std::fs::write(&p, &data)?;
        saved.push(relative(&d, &p));
    }
    if !saved.is_empty() {
        s.watcher.announce(&id, saved.clone(), &client.0);
    }
    Ok(Json(json!({ "files": saved })))
}

fn sanitize(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let s: String = base
        .chars()
        .map(|c| if c.is_alphanumeric() || ".-_".contains(c) { c.to_ascii_lowercase() } else { '-' })
        .collect();
    let s = s.trim_matches('-').to_string();
    if s.is_empty() || s.starts_with('.') { format!("{}{s}", pick("datei", "file")) } else { s }
}
