//! Beobachtet geöffnete Dokumente auf Änderungen von außen (z. B. durch
//! einen anderen Editor oder `git pull`) und meldet sie per Server-Sent Events.
//!
//! Ein Dokument kann in mehreren Oberflächen (Browserfenstern) zugleich offen
//! sein. Es wird beobachtet, bis die letzte es schließt oder die Verbindung
//! verliert. Was eine Oberfläche selbst schreibt, erfahren die anderen sofort
//! über [`Watchers::announce`].

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use tokio::sync::broadcast;

use super::Event;

struct Active {
    /// Beobachtet den Ordner, solange der Eintrag besteht.
    _watcher: RecommendedWatcher,
    /// Oberflächen, die das Dokument geöffnet haben.
    clients: HashSet<String>,
}

pub struct Watchers {
    events: broadcast::Sender<Event>,
    active: Mutex<HashMap<String, Active>>,
    /// Offene Ereignisströme je Oberfläche. Nach einem Verbindungsabbruch
    /// können sich der alte und der neue Strom kurz überschneiden.
    streams: Mutex<HashMap<String, usize>>,
    /// Zuletzt vom Server selbst geschriebene Dateien (hier ignoriert, siehe `announce`).
    own_writes: Arc<Mutex<HashMap<PathBuf, Instant>>>,
}

impl Watchers {
    pub fn new(events: broadcast::Sender<Event>) -> Self {
        Self {
            events,
            active: Mutex::new(HashMap::new()),
            streams: Mutex::new(HashMap::new()),
            own_writes: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Vor einem eigenen Schreibzugriff aufrufen; danach folgt `announce`.
    pub fn note_write(&self, path: &Path) {
        let mut w = self.own_writes.lock();
        w.insert(path.to_path_buf(), Instant::now());
        w.retain(|_, t| t.elapsed() < Duration::from_secs(10));
    }

    /// Meldet abgeschlossene Änderungen einer Oberfläche an alle anderen. Der
    /// Absender steht in `origin` und übergeht die Meldung.
    pub fn announce(&self, id: &str, paths: Vec<String>, client: &str) {
        let _ = self.events.send(Event::FilesChanged { id: id.to_string(), paths, origin: Some(client.to_string()) });
    }

    pub fn watch(&self, id: &str, root: &Path, client: &str) {
        let mut active = self.active.lock();
        if let Some(a) = active.get_mut(id) {
            a.clients.insert(client.to_string());
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel::<notify::Result<notify::Event>>();
        let Ok(mut watcher) = notify::recommended_watcher(tx) else { return };
        if watcher.watch(root, RecursiveMode::Recursive).is_err() {
            return;
        }
        active.insert(id.to_string(), Active { _watcher: watcher, clients: HashSet::from([client.to_string()]) });
        let events = self.events.clone();
        let own = self.own_writes.clone();
        let root = root.to_path_buf();
        let id = id.to_string();
        std::thread::spawn(move || {
            let mut pending: HashSet<String> = HashSet::new();
            loop {
                let timeout = if pending.is_empty() { Duration::from_secs(3600) } else { Duration::from_millis(250) };
                match rx.recv_timeout(timeout) {
                    Ok(Ok(ev)) => {
                        if matches!(ev.kind, notify::EventKind::Access(_)) {
                            continue;
                        }
                        for p in ev.paths {
                            let Ok(rel) = p.strip_prefix(&root) else { continue };
                            let rel = rel.to_string_lossy().replace('\\', "/");
                            if rel.is_empty() || rel.starts_with(".git") || crate::manifest::is_data_dir(rel.split('/').next().unwrap_or_default()) {
                                continue;
                            }
                            let recent = own.lock().get(&p).map(|t| t.elapsed() < Duration::from_millis(1500)).unwrap_or(false);
                            if !recent {
                                pending.insert(rel);
                            }
                        }
                    }
                    Ok(Err(_)) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if !pending.is_empty() {
                            let paths: Vec<String> = pending.drain().collect();
                            let _ = events.send(Event::FilesChanged { id: id.clone(), paths, origin: None });
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });
    }

    /// Eine Oberfläche hat das Dokument geschlossen.
    pub fn unwatch(&self, id: &str, client: &str) {
        let mut active = self.active.lock();
        if let Some(a) = active.get_mut(id) {
            a.clients.remove(client);
            if a.clients.is_empty() {
                active.remove(id);
            }
        }
    }

    /// Beendet die Beobachtung für alle (das Dokument wird entfernt).
    pub fn remove(&self, id: &str) {
        self.active.lock().remove(id);
    }

    /// Ein Ereignisstrom wurde geöffnet.
    pub fn connect(&self, client: &str) {
        *self.streams.lock().entry(client.to_string()).or_default() += 1;
    }

    /// Ein Ereignisstrom endet. Mit dem letzten Strom einer Oberfläche (Fenster
    /// geschlossen, Seite neu geladen) enden auch ihre Beobachtungen.
    pub fn disconnect(&self, client: &str) {
        {
            let mut streams = self.streams.lock();
            if let Some(n) = streams.get_mut(client) {
                *n -= 1;
                if *n > 0 {
                    return;
                }
                streams.remove(client);
            }
        }
        self.active.lock().retain(|_, a| {
            a.clients.remove(client);
            !a.clients.is_empty()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::TempDir;

    fn watchers() -> (Watchers, TempDir) {
        (Watchers::new(broadcast::channel(8).0), TempDir::new())
    }

    #[test]
    fn stays_active_until_last_client_leaves() {
        let (w, dir) = watchers();
        w.watch("doc", dir.path(), "a");
        w.watch("doc", dir.path(), "b");
        w.unwatch("doc", "a");
        assert!(w.active.lock().contains_key("doc"));
        // Wiederholtes Abmelden derselben Oberfläche zählt nicht doppelt.
        w.unwatch("doc", "a");
        assert!(w.active.lock().contains_key("doc"));
        w.unwatch("doc", "b");
        assert!(w.active.lock().is_empty());
    }

    #[test]
    fn closed_window_releases_its_documents() {
        let (w, dir) = watchers();
        w.connect("a");
        w.watch("doc", dir.path(), "a");
        // Neu verbunden, bevor der alte Strom als beendet erkannt wurde.
        w.connect("a");
        w.disconnect("a");
        assert!(w.active.lock().contains_key("doc"));
        w.disconnect("a");
        assert!(w.active.lock().is_empty());
    }
}
