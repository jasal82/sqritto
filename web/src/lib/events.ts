import { useEffect, useRef } from 'react';
import { clientId } from './api';

export type ServerEvent =
  /** `origin`: Fenster, das selbst geschrieben hat; fehlt bei Änderungen von außerhalb. */
  | { type: 'files-changed'; id: string; paths: string[]; origin?: string }
  | { type: 'library-changed' }
  /** Verbindung wiederhergestellt: Meldungen können fehlen (kommt nicht vom Server). */
  | { type: 'reconnected' };

type Handler = (e: ServerEvent) => void;

const handlers = new Set<Handler>();
let source: EventSource | null = null;

function ensure() {
  if (source) return;
  source = new EventSource(`/api/events?client=${clientId}`);
  let opened = false;
  source.onopen = () => {
    if (opened) handlers.forEach((h) => h({ type: 'reconnected' }));
    opened = true;
  };
  source.onmessage = (msg) => {
    try {
      const ev = JSON.parse(msg.data) as ServerEvent;
      handlers.forEach((h) => h(ev));
    } catch {
      /* ignorieren */
    }
  };
  source.onerror = () => {
    // EventSource verbindet sich selbst neu.
  };
}

/** Abonniert Server-Ereignisse (Dateiänderungen von außen, Bibliothek). */
export function useServerEvents(handler: Handler) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    ensure();
    const h: Handler = (e) => ref.current(e);
    handlers.add(h);
    return () => {
      handlers.delete(h);
    };
  }, []);
}
