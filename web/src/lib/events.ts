// Ereignisse vom Server (Änderungen durch andere Fenster oder Programme, Bibliothek).
//
// Jede Seite hält dafür eine Verbindung offen, üblicherweise einen WebSocket: Er zählt nicht zu
// den sechs Verbindungen, die ein Browser je Server zulässt. Kommt keiner zustande (manche
// Reverse-Proxys leiten sie nicht weiter), bleiben Server-Sent Events – dann ist mit dem sechsten
// offenen Tab allerdings Schluss, weil keine Verbindung für andere Anfragen übrig ist.

import { useEffect, useRef } from 'react';
import { clientId } from './api';

export type ServerEvent =
  /** `origin`: Fenster, das selbst geschrieben hat; fehlt bei Änderungen von außerhalb. */
  | { type: 'files-changed'; id: string; paths: string[]; origin?: string }
  | { type: 'library-changed' }
  /** Verbindung wiederhergestellt: Meldungen können fehlen (kommt nicht vom Server). */
  | { type: 'reconnected' };

type Handler = (e: ServerEvent) => void;

/** Pause vor einem neuen Verbindungsversuch. */
const RETRY_MS = 2000;
/** So lange darf der Aufbau eines WebSockets dauern, bevor Server-Sent Events übernehmen. */
const OPEN_TIMEOUT_MS = 10_000;

const handlers = new Set<Handler>();
let connection: WebSocket | EventSource | null = null;
let started = false;
/** Ein WebSocket kam schon zustande – scheitert ein späterer, ist der Server nicht erreichbar. */
let socketsWork = false;
/** Seit der letzten Verbindung können Meldungen fehlen. */
let missed = false;
let retry: number | undefined;

function emit(e: ServerEvent) {
  handlers.forEach((h) => h(e));
}

function onOpen() {
  if (missed) emit({ type: 'reconnected' });
  missed = false;
}

function onMessage(msg: MessageEvent<string>) {
  try {
    emit(JSON.parse(msg.data) as ServerEvent);
  } catch {
    /* ignorieren */
  }
}

function connectSocket() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${scheme}://${location.host}/api/events/socket?client=${clientId}`);
  connection = socket;
  const timeout = window.setTimeout(() => {
    missed = true;
    socket.close();
  }, OPEN_TIMEOUT_MS);
  socket.onopen = () => {
    window.clearTimeout(timeout);
    socketsWork = true;
    onOpen();
  };
  socket.onmessage = onMessage;
  socket.onclose = () => {
    window.clearTimeout(timeout);
    if (connection !== socket) return; // selbst getrennt
    connection = null;
    if (!socketsWork) return connectStream();
    missed = true;
    retry = window.setTimeout(connectSocket, RETRY_MS);
  };
}

function connectStream() {
  const source = new EventSource(`/api/events?client=${clientId}`);
  connection = source;
  source.onopen = onOpen;
  source.onmessage = onMessage;
  // EventSource verbindet sich selbst neu.
  source.onerror = () => {
    missed = true;
  };
}

function disconnect() {
  window.clearTimeout(retry);
  const open = connection;
  connection = null;
  missed = true;
  open?.close();
}

function start() {
  if (started) return;
  started = true;
  connectSocket();
  // Der Browser behält verlassene Seiten für „Zurück“ im Speicher. Sie sollen keine Verbindung
  // belegen und ihr Dokument nicht weiter beobachten lassen; kehrt eine zurück, gleicht sie sich ab.
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && !connection) connectSocket();
  });
}

/** Abonniert Server-Ereignisse (Dateiänderungen von außen, Bibliothek). */
export function useServerEvents(handler: Handler) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    start();
    const h: Handler = (e) => ref.current(e);
    handlers.add(h);
    return () => {
      handlers.delete(h);
    };
  }, []);
}
