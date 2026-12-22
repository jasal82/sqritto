// Ziele für Querverweise und Vorlagen für Diagramme, gemeinsam genutzt von
// Autovervollständigung, Werkzeugleiste und Befehlspalette.

import { Boxes, ChartGantt, GitFork, MessagesSquare, Network, Table2, Workflow, type LucideIcon } from 'lucide-react';
import { t } from '../lib/i18n';
import type { FigureInfo, Heading } from '../lib/types';

export interface PageTargets {
  path: string;
  title: string;
  headings: Heading[];
  figures: FigureInfo[];
}

export interface ReferenceTarget {
  kind: 'page' | 'section' | 'figure' | 'table';
  /** Linkziel aus Sicht der aktuellen Seite, z. B. `install.mdoc#schritte`. */
  href: string;
  /** Nummer oder Titel, z. B. „Abbildung 3.2“ oder „2.1 Voraussetzungen“. */
  label: string;
  /** Beschriftung bzw. Seite. */
  detail: string;
}

export function relativePath(from: string, to: string): string {
  const a = from.split('/').slice(0, -1);
  const b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/');
}

export function referenceTargets(pages: PageTargets[], currentPath: string): ReferenceTarget[] {
  return pages.flatMap((p) => {
    const rel = p.path === currentPath ? '' : relativePath(currentPath, p.path);
    const chapter = p.headings.find((h) => h.level === 1)?.number;
    const title = chapter ? `${chapter} ${p.title}` : p.title;
    const targets: ReferenceTarget[] = rel ? [{ kind: 'page', href: rel, label: title, detail: '' }] : [];
    for (const h of p.headings) {
      if (h.level < 2) continue;
      targets.push({ kind: 'section', href: `${rel}#${h.id}`, label: h.number ? `${h.number} ${h.text}` : h.text, detail: p.title });
    }
    for (const f of p.figures ?? []) {
      targets.push({ kind: f.kind, href: `${rel}#${f.id}`, label: f.label, detail: f.caption || p.title });
    }
    return targets;
  });
}

export interface Snippet {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  /** CodeMirror-Snippet mit `${Platzhaltern}`. */
  text: string;
}

const fence = (language: string, id: string, code: string) =>
  `\`\`\`${language} {% #\${${id}} caption="\${${t('Beschriftung')}}" %}\n${code}\n\`\`\``;

export const diagramSnippets = (): Snippet[] => [
  {
    id: 'flowchart',
    label: t('Flussdiagramm'),
    description: 'Mermaid',
    icon: Workflow,
    text: fence('mermaid', t('ablauf'), `flowchart LR\n  A[${t('Anfrage')}] --> B{${t('Gültig?')}}\n  B -- ${t('ja')} --> C[${t('Ausführen')}]\n  B -- ${t('nein')} --> D[${t('Ablehnen')}]`),
  },
  {
    id: 'sequence',
    label: t('Sequenzdiagramm'),
    description: 'Mermaid',
    icon: MessagesSquare,
    text: fence('mermaid', t('sequenz'), `sequenceDiagram\n  participant K as ${t('Kunde')}\n  participant S as Server\n  K->>S: ${t('Anfrage')}\n  S-->>K: ${t('Antwort')}`),
  },
  {
    id: 'class',
    label: t('Klassendiagramm'),
    description: 'Mermaid',
    icon: Network,
    text: fence('mermaid', t('klassen'), `classDiagram\n  class ${t('Bestellung')} {\n    +int ${t('nummer')}\n    +${t('pruefen')}() bool\n  }\n  ${t('Bestellung')} "1" --> "*" Position`),
  },
  {
    id: 'gantt',
    label: t('Zeitplan (Gantt)'),
    description: 'Mermaid',
    icon: ChartGantt,
    text: fence('mermaid', t('zeitplan'), `gantt\n  dateFormat YYYY-MM-DD\n  axisFormat %d.%m.\n  section ${t('Projekt')}\n  ${t('Entwurf')} :a, 2027-01-11, 10d\n  ${t('Umsetzung')} :after a, 20d`),
  },
  {
    id: 'component',
    label: t('Komponentendiagramm'),
    description: 'PlantUML',
    icon: Boxes,
    text: fence('plantuml', t('komponenten'), `package "Backend" {\n  [API] --> [${t('Dienst')}]\n  database "${t('Daten')}" as DB\n}\n[Browser] --> [API]\n[${t('Dienst')}] --> DB`),
  },
  {
    id: 'usecase',
    label: t('Anwendungsfälle'),
    description: 'PlantUML',
    icon: GitFork,
    text: fence('plantuml', t('anwendungsfaelle'), `left to right direction\nactor ${t('Kunde')}\n${t('Kunde')} --> (${t('Bestellen')})\n${t('Kunde')} --> (${t('Bezahlen')})`),
  },
];

export const tableSnippet = (): Snippet => ({
  id: 'captioned-table',
  label: t('Tabelle mit Beschriftung'),
  description: t('Mit Nummer, als Ziel für Querverweise'),
  icon: Table2,
  text: `{% table #\${${t('kennung')}} caption="\${${t('Beschriftung')}}" %}\n| ${t('Spalte {n}', { n: 1 })} | ${t('Spalte {n}', { n: 2 })} |\n|:--|:--|\n| ${t('Wert')} | ${t('Wert')} |\n{% /table %}`,
});
