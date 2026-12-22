// Englische Texte: Werkzeugleiste (pages/editor/Toolbar.tsx).
export default {
  // Typst-Bausteine
  Abbildung: 'Figure',
  'Bild mit Beschriftung': 'Image with caption',
  Tabelle: 'Table',
  'Tabelle mit Kopfzeile': 'Table with header row',
  Raster: 'Grid',
  'Zweispaltiges Layout': 'Two-column layout',
  'Box mit Rahmen': 'Framed box',
  'Hervorgehobener Block': 'Highlighted block',
  Seitenumbruch: 'Page break',
  Fußnote: 'Footnote',
  Verweis: 'Reference',
  'Auf Label verweisen': 'Reference a label',
  Variable: 'Variable',
  'let-Bindung': 'let binding',

  // Querverweise, Diagramme
  Querverweis: 'Cross-reference',
  Abbildungen: 'Figures',
  Tabellen: 'Tables',
  Abschnitte: 'Sections',
  'Diagramme und Tabellen': 'Diagrams and tables',
  'Abbildungen und Tabellen erscheinen hier, sobald sie eine Kennung haben, z. B. `{% #plan %}`.':
    'Figures and tables appear here as soon as they have an ID, e.g. `{% #plan %}`.',

  // Schaltflächen
  'Dokument formatiert': 'Document formatted',
  'Formatieren nicht möglich': 'Could not format',
  Formatierung: 'Formatting',
  'Überschrift 1': 'Heading 1',
  'Überschrift 2': 'Heading 2',
  'Überschrift 3': 'Heading 3',
  Fett: 'Bold',
  Kursiv: 'Italic',
  Durchgestrichen: 'Strikethrough',
  Code: 'Code',
  Link: 'Link',
  Aufzählung: 'Bulleted list',
  'Nummerierte Liste': 'Numbered list',
  Checkliste: 'Checklist',
  Zitat: 'Quote',
  'Bild einfügen (hochladen)': 'Insert image (upload)',
  Codeblock: 'Code block',
  Formel: 'Formula',
  Trennlinie: 'Divider',
  'Markdoc formatieren': 'Format Markdoc',
} satisfies Record<string, string>;
