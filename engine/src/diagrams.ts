// Diagramme als Code: ```mermaid und ```plantuml (oder ```puml). Gezeichnet
// wird im Hauptprogramm (src/diagrams.rs), einmal für beide Ausgaben.

import type { RenderableTreeNode, Tag } from '@markdoc/markdoc';
import type { HostApi } from './html';
import type { RefPage } from './refs';
import { diagramKind, isTag } from './util';
import { ui } from './i18n';

export interface Diagram {
  svg: string;
  /** Natürliche Größe in CSS-Pixeln. */
  width: number;
  height: number;
  /** Pfad der virtuellen Datei für Typst. */
  file: string;
}

/** Platzhalter vor allen IDs im SVG (siehe `ID_PREFIX` in src/diagrams.rs). */
const ID_PREFIX = /ts-dia-/g;

const DRAWN = new WeakMap<object, Diagram>();

/** Das gezeichnete Diagramm eines Code-Blocks, sofern es fehlerfrei ist. */
export function diagramOf(tag: Tag): Diagram | undefined {
  return DRAWN.get(tag);
}

/** Zeichnet alle Diagramme und liefert ihre SVG-Dateien für Typst. */
export function drawDiagrams(pages: RefPage[], host: HostApi): Record<string, string> {
  const files: Record<string, string> = {};
  if (!host.diagram) return files;
  let count = 0;

  for (const page of pages) {
    let line: number | undefined;
    const visit = (node: RenderableTreeNode) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!isTag(node)) return;
      const a = node.attributes;
      if (typeof a['data-line'] === 'number') line = a['data-line'];
      const kind = node.name === 'ts:fence' && a.render ? diagramKind(a.language) : undefined;
      if (!kind) return node.children.forEach(visit);

      const r = JSON.parse(host.diagram!(kind, String(a.content ?? '')));
      if (r.error) {
        const name = kind === 'mermaid' ? 'Mermaid' : 'PlantUML';
        // Zeile 1 des Diagramms steht direkt unter dem Beginn des Code-Blocks.
        const at = line !== undefined && r.line ? line + r.line : line;
        page.fail(ui(`${name}-Diagramm ist fehlerhaft: ${r.error}`, `Invalid ${name} diagram: ${r.error}`), at);
        return;
      }
      const id = ++count;
      const svg = String(r.svg).replace(ID_PREFIX, `ts-dia${id}-`);
      const file = `/__sqritto__/diagrams/${id}.svg`;
      files[file] = svg;
      DRAWN.set(node, { svg, width: r.width, height: r.height, file });
    };
    visit(page.tree);
  }
  return files;
}
