//! Prüft den Server von außen: zwei Oberflächen („a“, „b“) arbeiten über HTTP
//! am selben Dokument.

use std::io::{BufRead, BufReader, Read};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

use serde_json::{Value as Json, json};
use tungstenite::client::IntoClientRequest;

use super::{ServerConfig, bind, serve};
use crate::library::Library;
use crate::testutil::TempDir;

const MANIFEST: &str = "[document]\ntitle = \"Test\"\nkind = \"markdoc\"\n";
const PAGE: &str = "content/index.mdoc";

struct TestServer {
    base: String,
    doc: String,
    dir: TempDir,
    _runtime: tokio::runtime::Runtime,
}

type Socket = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

struct Reply {
    status: u16,
    version: Option<String>,
    pdf_error: Option<String>,
    body: Vec<u8>,
}

impl Reply {
    fn text(&self) -> &str {
        std::str::from_utf8(&self.body).unwrap()
    }
}

impl TestServer {
    fn start() -> Self {
        let dir = TempDir::new();
        dir.write("ws/doc/sqritto.toml", MANIFEST);
        dir.write(&format!("ws/doc/{PAGE}"), "# Start\n");
        let library = Library::open(dir.path().join("ws"), dir.path().join("cfg"), true).unwrap();
        let cfg = ServerConfig {
            library: Arc::new(library),
            local: false,
            host: "127.0.0.1".into(),
            port: 0,
            token: None,
            cache_dir: dir.path().join("cache"),
            focus: None,
            idle_exit: None,
            wait_for_port: false,
        };
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let (listener, addr) = runtime.block_on(bind(&cfg)).unwrap();
        runtime.spawn(serve(cfg, listener));
        let mut s = Self { base: format!("http://{addr}/api"), doc: String::new(), dir, _runtime: runtime };
        let docs: Json = serde_json::from_str(s.call("GET", "/documents", "a", None, b"").text()).unwrap();
        s.doc = docs[0]["id"].as_str().unwrap().to_string();
        s
    }

    fn call(&self, method: &str, path: &str, client: &str, version: Option<&str>, body: &[u8]) -> Reply {
        let mut req = ureq::request(method, &format!("{}{path}", self.base)).set("X-Sqritto-Client", client);
        if let Some(v) = version {
            req = req.set("X-Sqritto-Version", v);
        }
        if body.starts_with(b"{") {
            req = req.set("Content-Type", "application/json");
        } else if body.starts_with(b"--test") {
            req = req.set("Content-Type", "multipart/form-data; boundary=test");
        }
        let res = match req.send_bytes(body) {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(e) => panic!("{method} {path}: {e}"),
        };
        let status = res.status();
        let version = res.header("X-Sqritto-Version").map(str::to_string);
        let pdf_error = res.header("X-Sqritto-Pdf-Error").map(|e| urlencoding::decode(e).unwrap().into_owned());
        let mut body = Vec::new();
        res.into_reader().read_to_end(&mut body).unwrap();
        Reply { status, version, pdf_error, body }
    }

    fn doc_path(&self, rest: &str) -> String {
        format!("/documents/{}/{rest}", self.doc)
    }

    fn read(&self, client: &str) -> Reply {
        self.call("GET", &self.doc_path(&format!("file?path={PAGE}")), client, None, b"")
    }

    fn save(&self, client: &str, version: Option<&str>, text: &str) -> Reply {
        self.call("PUT", &self.doc_path(&format!("file?path={PAGE}")), client, version, text.as_bytes())
    }

    fn on_disk(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("ws/doc").join(PAGE)).unwrap()
    }

    /// Ereignisstrom einer Oberfläche.
    fn events(&self, client: &str) -> Receiver<Json> {
        let res = ureq::get(&format!("{}/events?client={client}", self.base)).call().unwrap();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(res.into_reader()).lines().map_while(Result::ok) {
                if let Some(data) = line.strip_prefix("data: ")
                    && tx.send(serde_json::from_str(data).unwrap()).is_err()
                {
                    break;
                }
            }
        });
        rx
    }

    /// WebSocket einer Oberfläche; `origin` ist die Seite, die ihn öffnet. Ein abgelehnter Aufbau
    /// liefert den HTTP-Status.
    fn socket(&self, client: &str, origin: &str) -> Result<Socket, u16> {
        let url = format!("{}/events/socket?client={client}", self.base.replacen("http", "ws", 1));
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert("Origin", origin.parse().unwrap());
        match tungstenite::connect(request) {
            Ok((socket, _)) => Ok(socket),
            Err(tungstenite::Error::Http(r)) => Err(r.status().as_u16()),
            Err(e) => panic!("WebSocket: {e}"),
        }
    }

    /// Ereignisse einer Oberfläche über einen WebSocket.
    fn socket_events(&self, client: &str) -> Receiver<Json> {
        let mut socket = self.socket(client, self.origin()).unwrap();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            while let Ok(msg) = socket.read() {
                if let tungstenite::Message::Text(text) = msg
                    && tx.send(serde_json::from_str(&text).unwrap()).is_err()
                {
                    break;
                }
            }
        });
        rx
    }

    /// Adresse, unter der die Oberfläche geöffnet ist.
    fn origin(&self) -> &str {
        self.base.trim_end_matches("/api")
    }
}

/// Wartet auf die Meldung einer Änderung an `path` und liefert ihren Absender.
fn origin_of_change(rx: &Receiver<Json>, path: &str) -> Json {
    let end = Instant::now() + Duration::from_secs(10);
    while let Ok(ev) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
        if ev["type"] == "files-changed" && ev["paths"].as_array().unwrap().iter().any(|p| p == path) {
            return ev["origin"].clone();
        }
    }
    panic!("keine Meldung für {path}");
}

fn multipart(name: &str, size: usize) -> Vec<u8> {
    let mut body = format!("--test\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\n\r\n").into_bytes();
    body.resize(body.len() + size, b'x');
    body.extend_from_slice(b"\r\n--test--\r\n");
    body
}

#[test]
fn stale_save_is_rejected_and_keeps_other_edits() {
    let s = TestServer::start();
    let (a, b) = (s.read("a"), s.read("b"));
    assert_eq!(a.version, b.version);

    let saved = s.save("a", a.version.as_deref(), "# Von A\n");
    assert_eq!(saved.status, 200, "{}", saved.text());
    // B kennt die Änderung von A noch nicht.
    assert_eq!(s.save("b", b.version.as_deref(), "# Von B\n").status, 409);
    assert_eq!(s.on_disk(), "# Von A\n");

    // Mit der Antwort des vorigen Speicherns geht es ohne neues Lesen weiter.
    let next = serde_json::from_str::<Json>(saved.text()).unwrap()["version"].as_str().unwrap().to_string();
    assert_eq!(s.save("a", Some(&next), "# Von A, weiter\n").status, 200);
    // Nach dem Neuladen kann auch B speichern.
    let b = s.read("b");
    assert_eq!(b.text(), "# Von A, weiter\n");
    assert_eq!(s.save("b", b.version.as_deref(), "# Von beiden\n").status, 200);
    // Derselbe Inhalt ist kein Konflikt (wiederholte Anfrage).
    assert_eq!(s.save("a", Some(&next), "# Von beiden\n").status, 200);

    // Eine gelöschte Datei wird nicht unbemerkt neu angelegt; ohne Stand
    // (Skripte) wird wie bisher immer geschrieben.
    let b = s.read("b");
    std::fs::remove_file(s.dir.path().join("ws/doc").join(PAGE)).unwrap();
    assert_eq!(s.save("b", b.version.as_deref(), "# Neu\n").status, 409);
    assert_eq!(s.save("b", None, "# Neu\n").status, 200);
}

#[test]
fn simultaneous_saves_let_exactly_one_win() {
    let s = TestServer::start();
    let base = s.read("a").version;
    let ok: usize = std::thread::scope(|scope| {
        let runs: Vec<_> = (0..8)
            .map(|i| {
                let (s, base) = (&s, base.as_deref());
                scope.spawn(move || s.save(&format!("c{i}"), base, &format!("# Fassung {i}\n")).status == 200)
            })
            .collect();
        runs.into_iter().map(|r| r.join().unwrap() as usize).sum()
    });
    assert_eq!(ok, 1);
}

#[test]
fn others_learn_about_changes() {
    let s = TestServer::start();
    let events = s.events("b");
    let change = |rest: &str, method: &str, body: Json| {
        let r = s.call(method, &s.doc_path(rest), "a", None, body.to_string().as_bytes());
        assert_eq!(r.status, 200, "{}", r.text());
    };
    s.save("a", None, "# Neu\n");
    assert_eq!(origin_of_change(&events, PAGE), "a");
    change("manifest", "PUT", json!({ "document": { "title": "Neuer Titel" } }));
    assert_eq!(origin_of_change(&events, "sqritto.toml"), "a");
    change("files", "POST", json!({ "action": "create", "path": "content/b.mdoc" }));
    assert_eq!(origin_of_change(&events, "content/b.mdoc"), "a");
    change("files", "POST", json!({ "action": "rename", "path": "content/b.mdoc", "to": "content/c.mdoc" }));
    assert_eq!(origin_of_change(&events, "content/c.mdoc"), "a");
    s.call("POST", &s.doc_path("upload"), "a", None, &multipart("bild.png", 10));
    assert_eq!(origin_of_change(&events, "assets/bild.png"), "a");
}

#[test]
fn socket_reports_own_and_outside_changes() {
    let s = TestServer::start();
    let events = s.socket_events("b");
    s.save("a", None, "# Neu\n");
    assert_eq!(origin_of_change(&events, PAGE), "a");
    assert_eq!(s.call("POST", &s.doc_path("watch"), "b", None, b"").status, 200);
    s.dir.write("ws/doc/content/extern.mdoc", "# Extern\n");
    assert_eq!(origin_of_change(&events, "content/extern.mdoc"), Json::Null);
}

#[test]
fn closed_socket_stops_watching() {
    let s = TestServer::start();
    let events = s.socket_events("b");
    let window = s.socket("a", s.origin()).unwrap();
    assert_eq!(s.call("POST", &s.doc_path("watch"), "a", None, b"").status, 200);
    s.dir.write("ws/doc/content/extern.mdoc", "# Extern\n");
    assert_eq!(origin_of_change(&events, "content/extern.mdoc"), Json::Null);

    // Ohne Abmeldung getrennt (Tab geschlossen, Seite verlassen): Danach beobachtet niemand mehr
    // das Dokument, Änderungen von außen werden also nicht länger gemeldet.
    drop(window);
    let silent = (0..10).any(|i| {
        s.dir.write("ws/doc/content/extern.mdoc", format!("# Extern {i}\n"));
        events.recv_timeout(Duration::from_secs(1)).is_err()
    });
    assert!(silent);
}

#[test]
fn other_sites_cannot_listen_in() {
    let s = TestServer::start();
    // Der Browser schickt `Origin` immer mit und schützt WebSockets sonst nicht.
    for origin in ["https://example.com", "http://127.0.0.1:1", "null"] {
        assert_eq!(s.socket("x", origin).err(), Some(403), "{origin}");
    }
    assert!(s.socket("x", s.origin()).is_ok());
}

#[test]
fn closing_a_window_keeps_watching_for_the_others() {
    let s = TestServer::start();
    let a = s.events("a");
    let b = s.events("b");
    for client in ["a", "b"] {
        assert_eq!(s.call("POST", &s.doc_path("watch"), client, None, b"").status, 200);
    }
    assert_eq!(s.call("DELETE", &s.doc_path("watch"), "a", None, b"").status, 200);
    drop(a);
    s.dir.write("ws/doc/content/extern.mdoc", "# Extern\n");
    assert_eq!(origin_of_change(&b, "content/extern.mdoc"), Json::Null);
}

#[test]
fn large_files_can_be_uploaded_and_saved() {
    let s = TestServer::start();
    const MB: usize = 1024 * 1024;
    let r = s.call("POST", &s.doc_path("upload"), "a", None, &multipart("gross.bin", 40 * MB));
    assert_eq!(r.status, 200, "{}", r.text());
    let size = std::fs::metadata(s.dir.path().join("ws/doc/assets/gross.bin")).unwrap().len();
    assert_eq!(size as usize, 40 * MB);
    assert_eq!(s.save("a", None, &"x".repeat(3 * MB)).status, 200);
}

#[test]
fn html_download_says_why_the_pdf_is_missing() {
    let s = TestServer::start();
    let export = || s.call("GET", &s.doc_path("export/html"), "a", None, b"");
    let r = export();
    assert_eq!((r.status, r.pdf_error), (200, None));

    // Ohne Alternativtext gibt es kein PDF/UA, das HTML-Paket entsteht trotzdem.
    s.dir.write("ws/doc/sqritto.toml", format!("{MANIFEST}[pdf]\nstandard = \"ua-1\"\n"));
    s.dir.write("ws/doc/assets/bild.png", include_bytes!("../../assets/icon/icon-128.png"));
    s.dir.write(&format!("ws/doc/{PAGE}"), "# Start\n\n![](../assets/bild.png)\n");
    let r = export();
    assert_eq!(r.status, 200);
    assert!(r.body.starts_with(b"PK"));
    let reason = r.pdf_error.unwrap();
    assert!(reason.contains("content/index.mdoc:3: Bild „../assets/bild.png“ hat keinen Alternativtext."), "{reason}");
}
