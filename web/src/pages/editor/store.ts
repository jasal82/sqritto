// Zustand und Steuerung des Editors: geöffnete Dateien (CodeMirror-Zustände),
// Autospeichern, Live-Übersetzung und Sprünge zwischen Quelle und Vorschau.

import { EditorState, Transaction, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { Prec } from '@codemirror/state';
import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import * as fmt from '../../editor/commands';
import { setDiagnostics, type Diagnostic as CmDiagnostic } from '@codemirror/lint';
import { create } from 'zustand';
import { api, ApiError } from '../../lib/api';
import { basename, extname, isManifest } from '../../lib/format';
import { t } from '../../lib/i18n';
import { toast, useApp } from '../../lib/store';
import type { CompileResult, ComponentDef, Diagnostic as SourceDiagnostic, DocDetail, FileNode, Manifest } from '../../lib/types';
import { baseExtensions, gutterCompartment, gutterExt, wrapCompartment, wrapExt } from '../../editor/setup';
import { markdocLanguage } from '../../editor/markdoc';
import { typstLanguage } from '../../editor/typst';
import { mustacheTemplate } from '../../editor/mustache';
import { confirm } from '../../ui';

export type FileKind = 'markdoc' | 'typst' | 'code' | 'image' | 'binary' | 'element';

// ---------------------------------------------------------------------------
// Element-Tabs: ein Tab „element:<name>“ bündelt alle Dateien eines eigenen
// Markdoc-Elements (components/<name>/…) in der Element-Ansicht.
// ---------------------------------------------------------------------------

const ELEMENT_PREFIX = 'element:';
export const elementTab = (name: string) => ELEMENT_PREFIX + name;
export const isElementTab = (path: string) => path.startsWith(ELEMENT_PREFIX);
export const elementName = (tab: string) => tab.slice(ELEMENT_PREFIX.length);
export const elementDir = (name: string) => `components/${name}`;

/** Bereich der Element-Ansicht: `settings` (Formular) oder ein Dateiname. */
export type ElementSection = string;

/** Liefert Elementname und Datei, wenn der Pfad zu einem eigenen Element gehört. */
export function elementFileOf(path: string): { name: string; file: string } | null {
  const m = /^components\/([^/]+)\/(.+)$/.exec(path);
  if (!m) return null;
  const dir = findNode(get().tree, `components/${m[1]}`);
  if (!dir?.children?.some((c) => c.kind === 'file' && c.name === 'component.json')) return null;
  return { name: m[1], file: m[2] };
}

function findNode(nodes: FileNode[], path: string): FileNode | null {
  for (const n of nodes) {
    if (n.path === path) return n;
    if (n.kind === 'dir' && n.children && path.startsWith(`${n.path}/`)) return findNode(n.children, path);
  }
  return null;
}

/** Dateien eines Elements (relativ zum Elementordner). */
export function elementFiles(tree: FileNode[], name: string): string[] {
  const out: string[] = [];
  const walk = (nodes: FileNode[], prefix: string) => {
    for (const n of nodes) {
      if (n.kind === 'file') out.push(prefix + n.name);
      else if (n.children) walk(n.children, `${prefix}${n.name}/`);
    }
  };
  walk(findNode(tree, elementDir(name))?.children ?? [], '');
  return out;
}

export function fileKind(path: string): FileKind {
  if (isElementTab(path)) return 'element';
  const ext = extname(path);
  if (['mdoc', 'md', 'markdoc'].includes(ext)) return 'markdoc';
  if (ext === 'typ') return 'typst';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'bmp', 'ico'].includes(ext)) return 'image';
  if (['pdf', 'ttf', 'otf', 'woff', 'woff2', 'zip', 'docx', 'xlsx'].includes(ext)) return 'binary';
  return 'code';
}

export interface PdfTarget {
  page: number;
  x: number;
  y: number;
  t: number;
}

export interface EditorStore {
  id: string;
  detail: DocDetail | null;
  manifest: Manifest | null;
  tree: FileNode[];
  components: ComponentDef[];
  tabs: string[];
  active: string | null;
  dirty: Record<string, true>;
  /**
   * Dateien mit eigenen Änderungen, die inzwischen auch an anderer Stelle
   * geändert oder gelöscht wurden. Sie werden erst nach einer Entscheidung
   * gespeichert (`resolveConflict`).
   */
  conflicts: Record<string, 'changed' | 'deleted'>;
  result: CompileResult | null;
  compiling: boolean;
  saveState: 'saved' | 'saving' | 'dirty' | 'error';
  saveError: string | null;
  cursor: { line: number; col: number; selected: number };
  words: number;
  previewMode: 'pdf' | 'html';
  previewSlug: string | null;
  pdfTarget: PdfTarget | null;
  htmlLine: { line: number; t: number } | null;
  panels: { sidebar: boolean; preview: boolean; problems: boolean; git: boolean };
  sidebarTab: 'files' | 'outline' | 'elements';
  loadError: string | null;
  /** Gewählter Bereich je Element-Tab. */
  elementSection: Record<string, ElementSection>;
  /** Zähler für Textänderungen (für abhängige Ansichten wie Formulare). */
  editTick: number;
}

const initial = (id: string): EditorStore => ({
  id,
  detail: null,
  manifest: null,
  tree: [],
  components: [],
  tabs: [],
  active: null,
  dirty: {},
  conflicts: {},
  result: null,
  compiling: false,
  saveState: 'saved',
  saveError: null,
  cursor: { line: 1, col: 1, selected: 0 },
  words: 0,
  previewMode: 'pdf',
  previewSlug: null,
  pdfTarget: null,
  htmlLine: null,
  panels: { sidebar: true, preview: true, problems: false, git: false },
  sidebarTab: 'files',
  loadError: null,
  elementSection: {},
  editTick: 0,
});

export const useEditor = create<EditorStore>(() => initial(''));

const set = (p: Partial<EditorStore> | ((s: EditorStore) => Partial<EditorStore>)) => useEditor.setState(p);
const get = () => useEditor.getState();

// ---------------------------------------------------------------------------
// Nicht-reaktiver Zustand
// ---------------------------------------------------------------------------

const states = new Map<string, EditorState>();
const savedText = new Map<string, string>();
/** Stand auf der Platte, auf dem der Text im Editor beruht (vom Server vergeben). */
const versions = new Map<string, string>();
const scroll = new Map<string, number>();
let view: EditorView | null = null;
/** Datei, deren Zustand gerade in `view` liegt. Weicht kurzzeitig von `active`
    ab (beim Laden, Schließen oder wenn ein Bild angezeigt wird). */
let shown: string | null = null;
let openSeq = 0;
let compileTimer: number | undefined;
let saveTimer: number | undefined;
let compileRunning = false;
let compileQueued = false;
let cursorTimer: number | undefined;

/** Aktuellen Stand der Ansicht unter der angezeigten Datei sichern. */
function syncShown() {
  if (view && shown && states.has(shown)) states.set(shown, view.state);
}

/** Zustand einer geöffneten Datei in die Ansicht holen. */
function show(path: string) {
  const next = states.get(path);
  if (!view || !next) return;
  syncShown();
  view.setState(next);
  shown = path;
  applyPrefs();
  applyDiagnostics();
}

export function attachView(v: EditorView | null) {
  syncShown();
  view = v;
  shown = null;
  const a = get().active;
  // Element-Tabs holen ihre Datei selbst in die Ansicht (showFile).
  if (v && a && !isElementTab(a)) {
    show(a);
    restoreScroll(a);
  }
}

function restoreScroll(path: string) {
  const top = scroll.get(path);
  if (top !== undefined) requestAnimationFrame(() => view && shown === path && (view.scrollDOM.scrollTop = top));
}

export function getView() {
  return view;
}

/** Pfad der Datei, die gerade in der Ansicht liegt. */
export function shownPath() {
  return shown;
}

export function getText(path: string): string | undefined {
  if (view && shown === path) return view.state.doc.toString();
  return states.get(path)?.doc.toString();
}

/**
 * Lesen und Speichern laufen nacheinander: Jeder Schreibvorgang setzt auf dem
 * Stand auf, den der vorige hinterlassen hat.
 */
let diskQueue: Promise<unknown> = Promise.resolve();
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const run = diskQueue.then(fn);
  diskQueue = run.catch(() => undefined);
  return run;
}

/** Datei lesen; Zeilenenden wie im Editor, damit der Vergleich mit `savedText` stimmt. */
async function readDisk(id: string, path: string): Promise<{ text: string; version: string }> {
  const { text, version } = await api.readFile(id, path);
  return { text: text.replace(/\r\n?/g, '\n'), version };
}

/** Gelesener oder gespeicherter Stand wird zur Grundlage der nächsten Änderung. */
function setBase(path: string, text: string, version: string) {
  savedText.set(path, text);
  versions.set(path, version);
}

/** Vergisst alles zu einer Datei, die nicht mehr geöffnet ist. */
function forget(path: string) {
  states.delete(path);
  savedText.delete(path);
  versions.delete(path);
  scroll.delete(path);
  // Die Ansicht zeigt evtl. noch die Datei; ihr Zustand darf beim nächsten
  // Wechsel nicht unter einem anderen Pfad gesichert werden.
  if (shown === path) shown = null;
}

function without<T>(record: Record<string, T>, paths: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([p]) => !paths.includes(p)));
}

/** Anzeige des Speicherstands passend zu offenen Änderungen und Konflikten. */
function saveStatus(dirty: EditorStore['dirty'], conflicts: EditorStore['conflicts']): Pick<EditorStore, 'saveState' | 'saveError'> {
  if (Object.keys(dirty).some((p) => !conflicts[p])) return { saveState: 'dirty', saveError: null };
  const open = Object.keys(conflicts);
  if (!open.length) return { saveState: 'saved', saveError: null };
  return { saveState: 'error', saveError: t('{path} wurde an anderer Stelle geändert.', { path: open[0] }) };
}

/** Lädt eine Datei in den Speicher, ohne sie anzuzeigen oder einen Tab zu öffnen. */
export async function ensureLoaded(path: string): Promise<boolean> {
  if (states.has(path)) return true;
  const id = get().id;
  try {
    const { text, version } = await queued(() => readDisk(id, path));
    const extra = await codeLanguage(path);
    if (get().id !== id) return false;
    if (!states.has(path)) {
      states.set(path, createState(path, text, extra));
      setBase(path, text, version);
      set((s) => ({ editTick: s.editTick + 1 }));
    }
    return true;
  } catch {
    return false;
  }
}

/** Zeigt eine (ggf. erst zu ladende) Datei in der Ansicht, ohne Tabs zu ändern. */
export async function showFile(path: string, line?: number, col?: number): Promise<boolean> {
  if (!(await ensureLoaded(path))) {
    toast.error(t('Datei konnte nicht geöffnet werden'), path);
    return false;
  }
  if (!view) return false;
  if (shown !== path) {
    show(path);
    restoreScroll(path);
  }
  if (line) gotoLine(line, col);
  countWords();
  onCursor(view);
  return true;
}

/**
 * Ersetzt den Text einer geladenen Datei (z. B. aus einem Formular). Es wird
 * nur der geänderte Bereich ersetzt, damit Auswahl und Rückgängig erhalten bleiben.
 * Änderungen anderer (`external`) nimmt „Rückgängig“ nicht zurück.
 */
export function setFileText(path: string, text: string, opts: { external?: boolean } = {}) {
  const cur = getText(path);
  if (cur === undefined || cur === text) return;
  let from = 0;
  while (from < cur.length && from < text.length && cur[from] === text[from]) from++;
  let endA = cur.length;
  let endB = text.length;
  while (endA > from && endB > from && cur[endA - 1] === text[endB - 1]) {
    endA--;
    endB--;
  }
  const spec = {
    changes: { from, to: endA, insert: text.slice(from, endB) },
    annotations: opts.external ? Transaction.addToHistory.of(false) : undefined,
  };
  if (view && shown === path) {
    view.dispatch(spec);
    return;
  }
  states.set(path, states.get(path)!.update(spec).state);
  onDocChanged(path);
}

// ---------------------------------------------------------------------------
// Laden
// ---------------------------------------------------------------------------

export async function loadDocument(id: string, initialFile?: string) {
  states.clear();
  savedText.clear();
  versions.clear();
  scroll.clear();
  shown = null;
  openSeq++;
  useEditor.setState(initial(id), true);
  try {
    const [detail, tree, comps] = await Promise.all([
      api.document(id),
      api.tree(id),
      api.components(id).catch(() => ({ components: [] as ComponentDef[], errors: [] })),
    ]);
    if (get().id !== id) return;
    const manifest = detail.manifest;
    let previewMode: 'pdf' | 'html' = manifest?.html.enabled && manifest.document.kind === 'markdoc' && !manifest.pdf.enabled ? 'html' : 'pdf';
    try {
      const saved = localStorage.getItem(`sqritto-preview:${id}`);
      if (saved === 'pdf' || saved === 'html') previewMode = saved;
    } catch {
      /* ignorieren */
    }
    set({ detail, manifest, tree, components: comps.components, result: detail.last, previewMode });
    document.title = `${detail.summary.title} – Sqritto`;
    void api.watch(id).catch(() => undefined);
    const first = initialFile ?? defaultFile(manifest, tree);
    if (first) await openFile(first);
    void compileNow();
  } catch (e) {
    set({ loadError: e instanceof Error ? e.message : String(e) });
  }
}

function flatten(nodes: FileNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.kind === 'file') out.push(n.path);
    if (n.children) flatten(n.children, out);
  }
  return out;
}

export function allFiles(): string[] {
  return flatten(get().tree);
}

function defaultFile(m: Manifest | null, tree: FileNode[]): string | null {
  const files = flatten(tree);
  if (m?.document.kind === 'typst') {
    const entry = m.typst.entry.replace(/^\//, '');
    if (files.includes(entry)) return entry;
    return files.find((f) => f.endsWith('.typ')) ?? null;
  }
  const content = m?.markdoc.content ?? 'content';
  const firstNav = m?.markdoc.nav.flatMap((s) => s.pages)[0];
  if (firstNav && files.includes(`${content}/${firstNav}`)) return `${content}/${firstNav}`;
  return files.find((f) => f === `${content}/index.mdoc`) ?? files.find((f) => f.endsWith('.mdoc')) ?? null;
}

export async function refreshTree() {
  const id = get().id;
  try {
    const tree = await api.tree(id);
    if (get().id === id) set({ tree });
  } catch {
    /* ignorieren */
  }
}

export async function refreshComponents() {
  const id = get().id;
  try {
    const c = await api.components(id);
    if (get().id === id) set({ components: c.components });
  } catch {
    /* ignorieren */
  }
}

export async function refreshManifest() {
  const id = get().id;
  const detail = await api.document(id);
  if (get().id !== id) return;
  set({ detail, manifest: detail.manifest });
  // Ist die Projektdatei selbst geöffnet, muss auch ihr Text nachziehen.
  for (const p of [...states.keys()]) if (isManifest(p)) void reloadFromDisk(p);
}

/** Nach einer Verbindungsunterbrechung: verpasste Änderungen nachholen. */
export async function resync() {
  void api.watch(get().id).catch(() => undefined);
  void refreshTree();
  void refreshComponents();
  void refreshManifest().catch(() => undefined);
  await Promise.all([...states.keys()].map(reloadFromDisk));
  await compileNow();
}

// ---------------------------------------------------------------------------
// Dateien
// ---------------------------------------------------------------------------

export function languageFor(path: string): Extension[] {
  const kind = fileKind(path);
  if (kind === 'markdoc') {
    return markdocLanguage({
      components: () => get().components,
      variables: () => [...Object.keys(get().manifest?.variables ?? {}), 'document.title', 'document.version', 'document.authors', 'page.title'],
      pages: () => (get().result?.outline ?? []).map((o) => ({ path: o.path, title: o.title, headings: o.headings, figures: o.figures })),
      files: () => allFiles(),
      currentPath: () => path,
    });
  }
  if (kind === 'typst') {
    return typstLanguage((text, offset, explicit) => api.complete(get().id, path, text, offset, explicit));
  }
  return [];
}

/** Sprachunterstützung für sonstige Dateien (HTML, CSS, JSON …), bei Bedarf nachgeladen. */
async function codeLanguage(path: string): Promise<Extension[]> {
  if (fileKind(path) !== 'code') return [];
  const extra: Extension[] = [];
  const el = /^components\/([^/]+)\/template\.html$/.exec(path);
  if (el) extra.push(mustacheTemplate(() => elementAttributes(el[1])));
  const desc = LanguageDescription.matchFilename(languages, basename(path));
  if (!desc) return extra;
  try {
    return [await desc.load(), ...extra];
  } catch {
    return extra;
  }
}

/** Attributnamen eines Elements aus seiner (ggf. ungespeicherten) Definition. */
export function elementAttributes(name: string): string[] {
  try {
    const def = JSON.parse(getText(`${elementDir(name)}/component.json`) ?? 'null');
    if (def && typeof def === 'object') return Object.keys(def.attributes ?? {});
  } catch {
    /* ungültiges JSON: auf den zuletzt geladenen Stand zurückgreifen */
  }
  return Object.keys(get().components.find((c) => c.name === name)?.attributes ?? {});
}

/** Tastenkürzel für die Formatierung (passend zur Werkzeugleiste). */
function formatKeymap(path: string): Extension[] {
  const kind = fileKind(path);
  if (kind !== 'markdoc' && kind !== 'typst') return [];
  const f = kind;
  return [
    Prec.high(
      keymap.of([
        { key: 'Mod-b', run: (v) => fmt.bold(v, f) },
        { key: 'Mod-i', run: (v) => fmt.italic(v, f) },
        { key: 'Mod-e', run: (v) => fmt.inlineCode(v) },
        { key: 'Mod-Shift-k', run: (v) => fmt.link(v, f) },
        { key: 'Mod-Alt-1', run: (v) => fmt.heading(v, f, 1) },
        { key: 'Mod-Alt-2', run: (v) => fmt.heading(v, f, 2) },
        { key: 'Mod-Alt-3', run: (v) => fmt.heading(v, f, 3) },
      ]),
    ),
  ];
}

function createState(path: string, text: string, extra: Extension[] = []): EditorState {
  const s = useApp.getState().settings;
  return EditorState.create({
    doc: text,
    extensions: baseExtensions({ lineNumbers: s.lineNumbers, wordWrap: s.wordWrap }, [
      ...languageFor(path),
      ...extra,
      ...formatKeymap(path),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) onDocChanged(path);
        if (u.selectionSet || u.docChanged) onCursor(u.view);
      }),
      EditorView.domEventHandlers({
        scroll: (_e, v) => {
          scroll.set(path, v.scrollDOM.scrollTop);
        },
      }),
    ]),
  });
}

export async function openFile(path: string, line?: number, col?: number) {
  // Dateien eigener Elemente öffnen sich in der Element-Ansicht.
  const el = elementFileOf(path);
  if (el) return openElement(el.name, el.file === 'component.json' ? 'settings' : el.file, line, col);
  const seq = ++openSeq;
  const id = get().id;
  const kind = fileKind(path);
  if (kind === 'element') {
    set((s) => ({ tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path], active: path }));
    return;
  }
  if (!states.has(path) && kind !== 'image' && kind !== 'binary') {
    let disk: { text: string; version: string };
    let extra: Extension[];
    try {
      disk = await queued(() => readDisk(id, path));
      extra = await codeLanguage(path);
    } catch (e) {
      if (seq === openSeq) toast.error(t('Datei konnte nicht geöffnet werden'), e);
      return;
    }
    if (get().id !== id) return;
    if (!states.has(path)) {
      states.set(path, createState(path, disk.text, extra));
      setBase(path, disk.text, disk.version);
    }
    // Während des Ladens wurde schon eine andere Datei gewählt: nur den Tab anlegen.
    if (seq !== openSeq) {
      set((s) => ({ tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path] }));
      return;
    }
  }
  set((s) => ({ tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path], active: path }));
  updatePreviewSlug(path);
  if (view && states.has(path)) {
    const swapped = shown !== path;
    if (swapped) show(path);
    const top = scroll.get(path);
    if (line) gotoLine(line, col);
    else if (swapped && top !== undefined) requestAnimationFrame(() => view && (view.scrollDOM.scrollTop = top));
    countWords();
    onCursor(view);
    // Vorschau zur neu geöffneten Datei bewegen
    const c = get().cursor;
    scheduleSync(c.line, c.col);
  }
}

/** Öffnet die Element-Ansicht, optional mit Bereich und Zeile. */
export async function openElement(name: string, section?: ElementSection, line?: number, col?: number) {
  const path = section && section !== 'settings' ? `${elementDir(name)}/${section}` : null;
  // Sprungziel vormerken, bevor die Ansicht wechselt (sie holt es sich ab).
  if (path && line) pendingReveal = { path, line, col };
  if (section) set((s) => ({ elementSection: { ...s.elementSection, [name]: section } }));
  await openFile(elementTab(name));
  if (path && shown === path) {
    const r = takeReveal(path);
    if (r) gotoLine(r.line, r.col);
  }
}

let pendingReveal: { path: string; line: number; col?: number } | null = null;

/** Sprungziel, das die Element-Ansicht nach dem Anzeigen einer Datei anspringt. */
export function takeReveal(path: string): { line: number; col?: number } | null {
  if (pendingReveal?.path !== path) return null;
  const r = pendingReveal;
  pendingReveal = null;
  return r;
}

/** Gehört die Datei zum Tab (bei Element-Tabs: alle Dateien des Elements)? */
export function tabOwns(tab: string, path: string): boolean {
  return isElementTab(tab) ? path.startsWith(`${elementDir(elementName(tab))}/`) : tab === path;
}

/** Schließt einen Tab. Ungespeicherte Änderungen werden geschrieben, außer
    `discard` ist gesetzt (z. B. weil die Datei gelöscht wurde). */
export function closeTab(path: string, opts: { discard?: boolean } = {}) {
  const st = get();
  if (!st.tabs.includes(path)) return;
  syncShown();
  const owned = [...new Set([...states.keys(), ...Object.keys(st.dirty)])].filter((p) => tabOwns(path, p));
  if (!isElementTab(path) && !owned.includes(path)) owned.push(path);
  const conflict = owned.find((p) => st.conflicts[p]);
  if (conflict && !opts.discard) {
    void confirm({
      title: t('Eigene Änderungen verwerfen?'),
      description: t('{path} wurde an anderer Stelle geändert. Deine Änderungen daran sind noch nicht gespeichert.', { path: conflict }),
      confirm: t('Verwerfen und schließen'),
      danger: true,
    }).then(async (ok) => {
      if (!ok) return;
      await saveNow(); // übrige Dateien des Tabs
      closeTab(path, { discard: true });
    });
    return;
  }
  const pending = opts.discard
    ? []
    : owned.filter((p) => st.dirty[p]).flatMap((p) => {
        const text = getText(p);
        return text === undefined ? [] : [[p, text] as const];
      });
  const idx = st.tabs.indexOf(path);
  const tabs = st.tabs.filter((t) => t !== path);
  const wasActive = st.active === path;
  const active = wasActive ? (tabs[Math.min(idx, tabs.length - 1)] ?? null) : st.active;
  const dirty = without(st.dirty, owned);
  const conflicts = without(st.conflicts, owned);
  // Noch laufende Speichervorgänge der Datei gehen vor; erst dann steht fest,
  // auf welchem Stand der letzte Text aufsetzt.
  for (const [p, text] of pending) {
    const saved = savedText.get(p);
    void queued(() => writeClosed(st.id, path, p, text, saved));
  }
  for (const p of owned) {
    const base = versions.get(p);
    forget(p);
    if (base !== undefined && pending.some(([x]) => x === p)) versions.set(p, base);
  }
  set({ tabs, active, dirty, conflicts, ...saveStatus(dirty, conflicts) });
  if (wasActive && active) void openFile(active);
}

/** Schreibt eine schon geschlossene Datei. Gelingt das nicht, öffnet sich ihr Tab wieder. */
async function writeClosed(id: string, tab: string, path: string, text: string, savedBefore?: string) {
  set({ saveState: 'saving' });
  try {
    await api.writeFile(id, path, text, versions.get(path));
    if (get().id !== id) return;
    versions.delete(path);
    set((s) => saveStatus(s.dirty, s.conflicts));
    void compileNow();
  } catch (e) {
    if (get().id !== id || states.has(path)) {
      toast.error(t('{path} konnte nicht gespeichert werden', { path }), e);
      return;
    }
    states.set(path, createState(path, text, await codeLanguage(path)));
    if (savedBefore !== undefined) savedText.set(path, savedBefore);
    set((s) => ({
      tabs: s.tabs.includes(tab) ? s.tabs : [...s.tabs, tab],
      dirty: { ...s.dirty, [path]: true },
      saveState: 'error',
      saveError: e instanceof Error ? e.message : String(e),
      editTick: s.editTick + 1,
    }));
    if (isConflict(e)) await reconcile(path);
    else toast.error(t('{path} konnte nicht gespeichert werden', { path }), e);
  }
}

export function gotoLine(line: number, col = 1) {
  if (!view) return;
  const doc = view.state.doc;
  const l = doc.line(Math.max(1, Math.min(line, doc.lines)));
  const pos = Math.min(l.from + Math.max(0, col - 1), l.to);
  view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
  view.focus();
}

/** Öffnet Datei und springt an Zeile/Spalte. */
export async function reveal(path: string, line?: number, col?: number) {
  if (get().active !== path) await openFile(path, line ?? undefined, col ?? undefined);
  else if (line) gotoLine(line, col);
}

function updatePreviewSlug(path: string) {
  const entry = get().result?.outline.find((o) => o.path === path);
  if (entry) set({ previewSlug: entry.slug });
}

const isConflict = (e: unknown) => e instanceof ApiError && e.status === 409;

/** Änderung einer Datei durch andere übernehmen (wenn hier unverändert). */
export async function reloadFromDisk(path: string) {
  if (!states.has(path)) return;
  await queued(() => reconcile(path));
}

/**
 * Gleicht eine geöffnete Datei mit der Platte ab. Ohne eigene Änderungen wird
 * der neue Stand übernommen, sonst entsteht ein Konflikt.
 */
async function reconcile(path: string) {
  const id = get().id;
  let disk: { text: string; version: string } | null;
  try {
    disk = await readDisk(id, path);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) return;
    disk = null;
  }
  if (get().id !== id || !states.has(path)) return;
  if (!disk) {
    if (get().dirty[path]) addConflict(path, 'deleted');
    else set((s) => ({ conflicts: without(s.conflicts, [path]) }));
    return;
  }
  const unchanged = disk.version === versions.get(path);
  if (!unchanged && get().dirty[path] && disk.text !== getText(path)) {
    addConflict(path, 'changed');
    return;
  }
  setBase(path, disk.text, disk.version);
  set((s) => ({ conflicts: without(s.conflicts, [path]) }));
  if (!unchanged) setFileText(path, disk.text, { external: true });
  // Löst sich ein Konflikt von selbst, geht es mit dem Speichern weiter.
  onDocChanged(path);
}

function addConflict(path: string, kind: 'changed' | 'deleted') {
  const known = get().conflicts[path];
  set((s) => {
    const conflicts = { ...s.conflicts, [path]: kind };
    return { conflicts, ...saveStatus(s.dirty, conflicts) };
  });
  if (!known && shown !== path) {
    toast.info(t('{path} wurde an anderer Stelle geändert.', { path }), t('Deine Änderungen daran sind noch nicht gespeichert. Öffne die Datei, um zu entscheiden.'));
  }
}

/** Aktueller Inhalt auf der Platte und eigener Text (für den Vergleich im Konflikt). */
export async function conflictTexts(path: string): Promise<{ old: string; new: string }> {
  const disk = await readDisk(get().id, path);
  return { old: disk.text, new: getText(path) ?? '' };
}

/** Konflikt lösen: eigene Fassung speichern oder die von der Platte übernehmen. */
export async function resolveConflict(path: string, keep: 'mine' | 'theirs') {
  const id = get().id;
  const done = await queued(async () => {
    let disk: { text: string; version: string } | null;
    try {
      disk = await readDisk(id, path);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) {
        toast.error(t('Datei konnte nicht geöffnet werden'), e);
        return false;
      }
      disk = null;
    }
    if (get().id !== id || !states.has(path)) return false;
    if (disk) setBase(path, disk.text, disk.version);
    else {
      // Ohne Stand wird die Datei neu angelegt.
      savedText.delete(path);
      versions.delete(path);
    }
    set((s) => ({ conflicts: without(s.conflicts, [path]) }));
    // Die eigene Fassung bleibt über „Rückgängig“ erreichbar.
    if (keep === 'theirs' && disk) setFileText(path, disk.text);
    onDocChanged(path);
    return true;
  });
  if (done) await saveAndCompile();
}

// ---------------------------------------------------------------------------
// Speichern und Übersetzen
// ---------------------------------------------------------------------------

function onDocChanged(path: string) {
  const text = getText(path);
  if (text === undefined) return;
  const isDirty = text !== savedText.get(path);
  set((s) => {
    const dirty = { ...s.dirty };
    if (isDirty) dirty[path] = true;
    else delete dirty[path];
    return { dirty, ...saveStatus(dirty, s.conflicts), editTick: s.editTick + 1 };
  });
  if (get().conflicts[path]) {
    // Eigene Änderungen zurückgenommen: Damit ist der Konflikt erledigt.
    if (!isDirty) void reloadFromDisk(path);
  } else if (isDirty) scheduleSaveAndCompile();
  countWordsSoon();
}

function scheduleSaveAndCompile() {
  window.clearTimeout(saveTimer);
  const delay = useApp.getState().settings.previewDelay;
  saveTimer = window.setTimeout(() => {
    void saveAndCompile();
  }, delay);
}

/** Speichert alle Änderungen. `false`, wenn welche offen bleiben (Fehler, Konflikt). */
export function saveNow(): Promise<boolean> {
  window.clearTimeout(saveTimer);
  return queued(saveDirty);
}

async function saveDirty(): Promise<boolean> {
  syncShown();
  const paths = Object.keys(get().dirty).filter((p) => !get().conflicts[p]);
  if (!paths.length) return !hasConflicts();
  set({ saveState: 'saving' });
  const id = get().id;
  try {
    for (const path of paths) {
      const text = getText(path);
      if (text === undefined) continue;
      try {
        const { version } = await api.writeFile(id, path, text, versions.get(path));
        if (get().id !== id) return true;
        // Auch für inzwischen geschlossene Dateien (siehe writeClosed).
        versions.set(path, version);
        if (!states.has(path)) continue;
        savedText.set(path, text);
      } catch (e) {
        if (!isConflict(e)) throw e;
        await reconcile(path);
        continue;
      }
      if (getText(path) === text) set((s) => ({ dirty: without(s.dirty, [path]) }));
    }
    set((s) => saveStatus(s.dirty, s.conflicts));
    return !hasConflicts();
  } catch (e) {
    set({ saveState: 'error', saveError: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

export async function compileNow() {
  window.clearTimeout(compileTimer);
  if (compileRunning) {
    compileQueued = true;
    return;
  }
  compileRunning = true;
  set({ compiling: true });
  const id = get().id;
  try {
    const result = await api.compile(id);
    if (get().id !== id) return;
    const first = !get().result;
    set({ result });
    if (first) {
      const c = get().cursor;
      scheduleSync(c.line, c.col);
    }
    applyDiagnostics();
    const a = get().active;
    if (a) updatePreviewSlug(a);
  } catch (e) {
    toast.error(t('Übersetzung fehlgeschlagen'), e);
  } finally {
    compileRunning = false;
    set({ compiling: false });
    if (compileQueued) {
      compileQueued = false;
      void compileNow();
    }
  }
}

export async function saveAndCompile() {
  // Ein Konflikt in einer Datei hält die Vorschau der übrigen nicht auf.
  if ((await saveNow()) || hasConflicts()) await compileNow();
}

/** Meldungen der Element-Vorschau (berücksichtigen ungespeicherte Änderungen). */
const previewDiags = new Map<string, SourceDiagnostic[]>();

/** Setzt die Vorschau-Meldungen für alle Dateien unterhalb von `scope`. */
export function setPreviewDiagnostics(scope: string, diags: SourceDiagnostic[]) {
  for (const k of [...previewDiags.keys()]) if (k.startsWith(scope)) previewDiags.delete(k);
  for (const d of diags) if (d.path.startsWith(scope)) previewDiags.set(d.path, [...(previewDiags.get(d.path) ?? []), d]);
  applyDiagnostics();
}

function toCmDiagnostics(state: EditorState, path: string): CmDiagnostic[] {
  const seen = new Set<string>();
  const list = [...(get().result?.diagnostics ?? []), ...(previewDiags.get(path) ?? [])].filter((d) => {
    const key = `${d.line}:${d.column}:${d.message}`;
    if (d.path !== path || !d.line || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const doc = state.doc;
  return list
    .map((d) => {
      const line = doc.line(Math.max(1, Math.min(d.line!, doc.lines)));
      let from = line.from + Math.max(0, (d.column ?? 1) - 1);
      let to = line.to;
      if (d.endLine && d.endColumn && d.endLine <= doc.lines) {
        const el = doc.line(d.endLine);
        to = Math.min(el.from + d.endColumn - 1, el.to);
      }
      from = Math.min(from, line.to);
      if (to <= from) {
        // Ganze Zeile markieren (Markdoc-Fehler ohne Spalte)
        from = line.from + (line.text.length - line.text.trimStart().length);
        to = Math.max(line.to, from);
      }
      return {
        from,
        to,
        severity: d.severity === 'info' ? 'info' : d.severity,
        message: d.message + (d.hints.length ? `\n${d.hints.map((h) => t('Hinweis: {hint}', { hint: h })).join('\n')}` : ''),
        source: d.source === 'typst' ? 'Typst' : 'Markdoc',
      } satisfies CmDiagnostic;
    });
}

export function applyDiagnostics() {
  if (!view || !shown) return;
  view.dispatch(setDiagnostics(view.state, toCmDiagnostics(view.state, shown)));
}

export function applyPrefs() {
  if (!view) return;
  const s = useApp.getState().settings;
  view.dispatch({
    effects: [
      gutterCompartment.reconfigure(gutterExt({ lineNumbers: s.lineNumbers, wordWrap: s.wordWrap })),
      wrapCompartment.reconfigure(wrapExt({ lineNumbers: s.lineNumbers, wordWrap: s.wordWrap })),
    ],
  });
}

// ---------------------------------------------------------------------------
// Cursor und Synchronisation
// ---------------------------------------------------------------------------

let wordsTimer: number | undefined;

function countWordsSoon() {
  window.clearTimeout(wordsTimer);
  wordsTimer = window.setTimeout(countWords, 600);
}

function countWords() {
  if (!view) return;
  const text = view.state.doc.toString();
  const words = text
    .replace(/\{%[\s\S]*?%\}/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  set({ words });
}

function onCursor(v: EditorView) {
  const sel = v.state.selection.main;
  const line = v.state.doc.lineAt(sel.head);
  const cursor = { line: line.number, col: sel.head - line.from + 1, selected: Math.abs(sel.to - sel.from) };
  const prev = get().cursor;
  if (prev.line !== cursor.line || prev.col !== cursor.col || prev.selected !== cursor.selected) set({ cursor });
  if (prev.line !== cursor.line) scheduleSync(cursor.line, cursor.col);
}

function scheduleSync(line: number, col: number) {
  if (!useApp.getState().settings.syncScroll) return;
  window.clearTimeout(cursorTimer);
  cursorTimer = window.setTimeout(() => void syncPreview(line, col), 260);
}

export async function syncPreview(line: number, col: number) {
  const st = get();
  const path = st.active;
  if (!path || !st.result || isElementTab(path)) return;
  if (st.previewMode === 'html') {
    set({ htmlLine: { line, t: Date.now() } });
    return;
  }
  if (!st.result.pages.length) return;
  try {
    const positions = await api.cursor(st.id, path, line, col);
    if (positions.length) set({ pdfTarget: { ...positions[0], t: Date.now() } });
  } catch {
    /* ignorieren */
  }
}

/** Klick in der PDF-Vorschau → Quelltext. */
export async function jumpFromPdf(page: number, x: number, y: number) {
  try {
    const target = await api.jump(get().id, page, x, y);
    if (!target) return;
    if (target.kind === 'file' && target.path) await reveal(target.path, target.line, target.column);
    else if (target.kind === 'url' && target.url) window.open(target.url, '_blank', 'noopener');
    else if (target.kind === 'position' && target.page !== undefined)
      set({ pdfTarget: { page: target.page, x: target.x ?? 0, y: target.y ?? 0, t: Date.now() } });
  } catch {
    /* ignorieren */
  }
}

export function setPanels(p: Partial<EditorStore['panels']>) {
  set((s) => ({ panels: { ...s.panels, ...p } }));
}

export function hasUnsaved(): boolean {
  return Object.keys(get().dirty).length > 0;
}

export function hasConflicts(): boolean {
  return Object.keys(get().conflicts).length > 0;
}

/** Vor dem Verlassen des Dokuments speichern; fragt nach, wenn das nicht geht. */
export async function readyToLeave(): Promise<boolean> {
  if (!hasUnsaved() || (await saveNow())) return true;
  return confirm({
    title: t('Dokument trotzdem verlassen?'),
    description: t('Einige Änderungen konnten nicht gespeichert werden und gehen verloren: {paths}', { paths: Object.keys(get().dirty).join(', ') }),
    confirm: t('Verlassen'),
    danger: true,
  });
}

/** Datei wurde umbenannt/verschoben: Tabs und Zustände nachziehen. */
export async function renamed(from: string, to: string) {
  const affected = (p: string) => p === from || p.startsWith(`${from}/`);
  const target = (p: string) => (affected(p) ? to + p.slice(from.length) : p);
  // Element-Tabs folgen ihrem Ordner, solange er ein Element bleibt.
  const tabTarget = (t: string): string | null => {
    if (!isElementTab(t)) return target(t);
    const m = /^components\/([^/]+)$/.exec(target(elementDir(elementName(t))));
    return m ? elementTab(m[1]) : null;
  };
  const moved = [...states.keys()].filter(affected);
  const extras = new Map(await Promise.all(moved.map(async (a) => [a, await codeLanguage(target(a))] as const)));
  syncShown();
  for (const a of moved) {
    const st = states.get(a);
    if (!st) continue;
    const b = target(a);
    // Neuer Zustand, damit Sprache und Speicherziel zum neuen Pfad passen.
    states.set(b, createState(b, st.doc.toString(), extras.get(a)));
    savedText.set(b, savedText.get(a) ?? '');
    const version = versions.get(a);
    if (version !== undefined) versions.set(b, version);
    const top = scroll.get(a);
    if (top !== undefined) scroll.set(b, top);
    forget(a);
  }
  set((s) => ({
    tabs: s.tabs.map(tabTarget).filter((t): t is string => !!t),
    active: s.active ? tabTarget(s.active) : null,
    dirty: Object.fromEntries(Object.keys(s.dirty).map((p) => [target(p), true as const])),
    conflicts: Object.fromEntries(Object.entries(s.conflicts).map(([p, kind]) => [target(p), kind])),
    elementSection: Object.fromEntries(
      Object.entries(s.elementSection).map(([n, sec]) => [elementName(tabTarget(elementTab(n)) ?? elementTab(n)), sec]),
    ),
  }));
  const a = get().active;
  if (a) void openFile(a);
}

export function removed(path: string) {
  const hit = (p: string) => p === path || p.startsWith(`${path}/`);
  for (const t of get().tabs) {
    if (isElementTab(t) ? hit(elementDir(elementName(t))) : hit(t)) closeTab(t, { discard: true });
  }
  // Gelöschte Dateien eines weiterhin geöffneten Elements verwerfen.
  const dropped = [...states.keys()].filter(hit);
  if (!dropped.length) return;
  for (const p of dropped) forget(p);
  set((s) => {
    const dirty = without(s.dirty, dropped);
    const conflicts = without(s.conflicts, dropped);
    return { dirty, conflicts, ...saveStatus(dirty, conflicts), editTick: s.editTick + 1 };
  });
}

export function insertAtCursor(fn: (v: EditorView) => void) {
  if (view) fn(view);
}

// Gewählte Vorschau je Dokument merken
useEditor.subscribe((s, prev) => {
  if (s.previewMode !== prev.previewMode && s.id) {
    try {
      localStorage.setItem(`sqritto-preview:${s.id}`, s.previewMode);
    } catch {
      /* ignorieren */
    }
  }
});
