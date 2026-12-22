//! Ereignisse für die Oberflächen (Änderungen an Dateien und an der Bibliothek).
//!
//! Üblich ist ein WebSocket. Bei HTTP/1.1 lässt ein Browser nur sechs Verbindungen je Server zu,
//! und ein dauerhaft offener Ereignisstrom belegt eine davon: Ab der sechsten Seite kämen gar
//! keine Anfragen mehr an. WebSockets zählen dabei nicht mit. Leitet ein Reverse-Proxy sie nicht
//! weiter, weicht die Oberfläche auf Server-Sent Events aus (siehe web/src/lib/events.ts).

use std::convert::Infallible;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures_util::Stream;
use serde::Deserialize;
use tokio::sync::broadcast::Receiver;
use tokio_stream::StreamExt;
use tokio_stream::wrappers::BroadcastStream;

use super::{ApiError, AppState, ClientGuard, Event};

/// So oft wird geprüft, ob die Gegenseite noch da ist; das hält auch Verbindungen über Proxys offen.
const PING: Duration = Duration::from_secs(20);

#[derive(Deserialize)]
pub struct EventsQuery {
    /// Kennung der Oberfläche; weder `WebSocket` noch `EventSource` können Kopfzeilen senden.
    #[serde(default)]
    client: String,
}

pub async fn stream(State(s): State<AppState>, Query(q): Query<EventsQuery>) -> Sse<impl Stream<Item = Result<SseEvent, Infallible>>> {
    let rx = s.events.subscribe();
    let guard = ClientGuard::new(s.inner.clone(), q.client);
    let stream = BroadcastStream::new(rx).filter_map(move |ev| {
        let _connected = &guard;
        let ev: Event = ev.ok()?;
        Some(Ok(SseEvent::default().data(serde_json::to_string(&ev).unwrap_or_default())))
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

pub async fn socket(State(s): State<AppState>, Query(q): Query<EventsQuery>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    if !same_origin(&headers) {
        return ApiError(StatusCode::FORBIDDEN, tr!("Zugriff von einer fremden Seite", "Access from another site")).into_response();
    }
    let rx = s.events.subscribe();
    let guard = ClientGuard::new(s.inner.clone(), q.client);
    ws.on_upgrade(move |socket| push(socket, rx, guard))
}

/// Anders als bei anderen Anfragen hindert der Browser fremde Seiten nicht daran, einen WebSocket
/// zu öffnen und mitzulesen. `Origin` muss deshalb zum aufgerufenen Server gehören.
fn same_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else { return true };
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    origin.to_str().ok().and_then(|o| o.split_once("://")).is_some_and(|(_, o)| o.eq_ignore_ascii_case(host))
}

async fn push(mut socket: WebSocket, mut events: Receiver<Event>, _connected: ClientGuard) {
    let mut ping = tokio::time::interval(PING);
    let mut answered = true;
    loop {
        tokio::select! {
            ev = events.recv() => {
                // Gingen Ereignisse verloren (zu langsame Verbindung), endet sie: Die Oberfläche
                // verbindet sich neu und gleicht dann alles ab.
                let Ok(ev) = ev else { break };
                let text = serde_json::to_string(&ev).unwrap_or_default();
                if socket.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
            _ = ping.tick() => {
                if !answered || socket.send(Message::Ping(Default::default())).await.is_err() {
                    break;
                }
                answered = false;
            }
            msg = socket.recv() => match msg {
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                Some(Ok(_)) => answered = true,
            },
        }
    }
}
