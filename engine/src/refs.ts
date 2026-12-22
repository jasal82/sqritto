// Nummern und Querverweise.
//
// Abbildungen, Tabellen und Abschnitte erhalten ihre Nummer hier, für beide
// Ausgaben in derselben Reihenfolge und nach demselben Schema wie in den
// Layout-Vorlagen. Typst zählt im PDF selbst; die HTML-Ausgabe übernimmt die
// hier vergebenen Nummern. Ein Verweis ist ein Link ohne Text: `[](#kennung)`
// wird zu „Abbildung 3.2“, `[](seite.mdoc#kennung)` verweist auf andere Seiten.

import type { RenderableTreeNode, Tag } from '@markdoc/markdoc';
import type { ComponentDef, FigureInfo, Heading, NumberingOptions } from './types';
import type { LinkResolver } from './links';
import { collapseWs, diagramKind, isTag, isUnnumbered, loneImage, textOf } from './util';
import { captionSeparator, quoted, refTerm, ui } from './i18n';

interface TagMeta {
  /** Typst-Label des Blocks (ohne spitze Klammern). */
  label?: string;
  /** Nummer einer Überschrift, z. B. `2.1`. */
  section?: string;
  /** Nummer einer Abbildung oder Tabelle für ihre Beschriftung, z. B. `Abbildung 3.2:`. */
  numbered?: string;
  /** Querverweis: Label und Ersatztext, falls das Ziel im PDF keine Nummer hat. */
  ref?: { label: string; fallback: string };
}

const META = new WeakMap<object, TagMeta>();

export function meta(tag: Tag): TagMeta {
  return META.get(tag) ?? {};
}

function setMeta(tag: Tag, m: TagMeta) {
  META.set(tag, { ...META.get(tag), ...m });
}

export interface RefPage {
  slug: string;
  title: string;
  tree: RenderableTreeNode;
  headings: Heading[];
  figures: FigureInfo[];
  warn(message: string, line?: number): void;
  /** Meldet einen Fehler, mit dem kein PDF und kein HTML-Paket entstehen darf. */
  fail(message: string, line?: number): void;
}

/** Abbildung oder Tabelle: Art, Beschriftung und Kennung. */
function numberedTag(tag: Tag, components: Map<string, ComponentDef>): { kind: 'figure' | 'table'; caption: string } | null {
  const a = tag.attributes;
  if (tag.name === 'p') {
    const img = loneImage(tag);
    return img ? { kind: 'figure', caption: String(img.attributes.title ?? '') } : null;
  }
  if (tag.name === 'table') return { kind: 'table', caption: String(a.caption ?? '') };
  if (tag.name === 'ts:fence') return a.render && diagramKind(a.language) ? { kind: 'figure', caption: String(a.caption ?? '') } : null;
  const kind = tag.name.startsWith('ts:') ? components.get(tag.name.slice(3))?.numbered : undefined;
  return kind ? { kind, caption: String(a.caption ?? '') } : null;
}

/** Zählt Überschriften wie `counter(heading)` in Typst mit dem Muster „1.1“. */
class SectionCounter {
  private state: number[] = [];
  step(level: number): string {
    while (this.state.length < level) this.state.push(0);
    this.state.length = level;
    this.state[level - 1]++;
    return this.state.join('.');
  }
  get chapter(): number {
    return this.state[0] ?? 0;
  }
}

/** Vergibt Nummern und Labels für alle Seiten in Dokumentreihenfolge. */
export function numberPages(
  pages: RefPage[],
  components: Map<string, ComponentDef>,
  links: LinkResolver,
  options: NumberingOptions,
  lang: string,
) {
  const sections = new SectionCounter();
  const count = { figure: 0, table: 0 };

  for (const page of pages) {
    const headings = new Map(page.headings.map((h) => [h.id, h]));
    // Überschriften haben Vorrang: Ihre Labels stehen immer im PDF.
    const ids = new Set(headings.keys());
    let line: number | undefined;

    const visit = (node: RenderableTreeNode, pdf: boolean, labelable: boolean) => {
      if (Array.isArray(node)) return node.forEach((n) => visit(n, pdf, labelable));
      if (!isTag(node)) return;
      const a = node.attributes;
      if (typeof a['data-line'] === 'number') line = a['data-line'];

      const level = /^h([1-6])$/.exec(node.name);
      if (level) {
        const h = headings.get(String(a.id ?? ''));
        const counted = pdf && !isUnnumbered(a.class) ? sections.step(Number(level[1])) : undefined;
        if (counted && level[1] === '1' && options.figures === 'chapter') count.figure = count.table = 0;
        const number = options.headings ? counted : undefined;
        if (number) setMeta(node, { section: number });
        if (h) {
          h.number = number;
          const fallback = quoted(h.text, lang);
          links.addRef(links.label(page.slug, h.id), number ? `${refTerm('section', lang)}\u00a0${number}` : fallback, fallback);
        }
        return;
      }

      const def = node.name.startsWith('ts:') ? components.get(node.name.slice(3)) : undefined;
      const isElement = node.name.startsWith('ts:') && node.name !== 'ts:fence';
      const inPdf = pdf && def?.pdf !== false;
      const block = isElement ? !!def && !((node as any).__inline ?? def.inline ?? false) : BLOCKS.has(node.name);

      let id = a.id ? String(a.id) : '';
      if (id && ids.has(id)) {
        page.warn(
          ui(
            `Die Kennung „${id}“ ist auf dieser Seite schon vergeben. Verweise führen zum anderen Element.`,
            `The ID “${id}” is already used on this page. References lead to the other element.`,
          ),
          line,
        );
        id = '';
        delete a.id;
      }
      if (id) ids.add(id);
      const label = links.label(page.slug, id);
      if (id && inPdf && labelable && block) {
        setMeta(node, { label });
        links.addLabel(label);
      }

      const numbered = inPdf ? numberedTag(node, components) : null;
      if (numbered && (id || numbered.caption)) {
        const n = ++count[numbered.kind];
        const chapter = options.figures === 'chapter' ? sections.chapter : 0;
        const text = `${refTerm(numbered.kind, lang)}\u00a0${chapter ? `${chapter}.${n}` : n}`;
        setMeta(node, { numbered: numbered.caption ? text + captionSeparator(lang) : text });
        if (id) {
          links.addRef(label, text, text);
          page.figures.push({ kind: numbered.kind, id, label: text.replace(/\u00a0/g, ' '), caption: numbered.caption, line });
        }
      }

      for (const c of node.children) {
        // Gesammelte Kinder sind im PDF Argumente und können kein Label tragen.
        const collected = !!def?.collect && isTag(c) && c.name === `ts:${def.collect}`;
        visit(c, inPdf && (!def?.collect || collected), !collected);
      }
    };
    visit(page.tree, true, true);

    const h1 = page.headings.find((h) => h.level === 1);
    const first = h1 && links.refFor(links.label(page.slug, h1.id));
    const title = quoted(page.title, lang);
    links.addRef(links.pageLabel(page.slug), first && h1.number ? first.text : title, title, h1 && links.label(page.slug, h1.id));
  }
}

/** Blöcke, die im PDF ein Label tragen können. */
const BLOCKS = new Set(['p', 'ul', 'ol', 'table', 'blockquote', 'ts:fence']);

/** Setzt in Links ohne Text die Bezeichnung ihres Ziels ein. */
export function resolveRefs(page: RefPage & { path: string }, links: LinkResolver) {
  let line: number | undefined;
  const visit = (node: RenderableTreeNode) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isTag(node)) return;
    if (typeof node.attributes['data-line'] === 'number') line = node.attributes['data-line'];
    if (node.name !== 'a' || hasContent(node)) return node.children.forEach(visit);

    const href = String(node.attributes.href ?? '');
    const target = links.resolve(page.path, href);
    node.children = [href];
    if (target.kind !== 'page') return;
    const label = target.anchor ? links.label(target.slug, target.anchor) : links.pageLabel(target.slug);
    const ref = links.refFor(label);
    if (ref) {
      node.children = [ref.text];
      setMeta(node, { ref: { label: ref.label, fallback: ref.fallback } });
    } else if (links.hasAnchor(label)) {
      page.warn(
        ui(
          `„${href}“ hat keine Nummer, auf die verwiesen werden kann. Gib dem Verweis einen Text: [Text](${href}).`,
          `“${href}” has no number to refer to. Give the reference a text: [text](${href}).`,
        ),
        line,
      );
    }
  };
  visit(page.tree);
}

function hasContent(tag: Tag): boolean {
  const img = (n: RenderableTreeNode): boolean => isTag(n) && (n.name === 'img' || n.name.startsWith('ts:') || n.children.some(img));
  return !!collapseWs(textOf(tag.children)) || tag.children.some(img);
}
