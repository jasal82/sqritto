import { test } from 'node:test';
import assert from 'node:assert/strict';

import { build, ctx, has } from './engine.mjs';

const site = { title: 'T', lang: 'de', staticBase: '_static/', extraCss: [], extraJs: [], preview: false };
const F = '```';

/** Baut mit einem Ersatz für das Zeichnen im Hauptprogramm (src/diagrams.rs). */
function run(source, extra = {}) {
  const calls = [];
  ctx.__host = {
    diagram(kind, code) {
      calls.push([kind, code]);
      if (code.includes('kaputt')) return JSON.stringify({ error: 'geht nicht', line: code.split('\n').findIndex((l) => l.includes('kaputt')) + 1 });
      return JSON.stringify({ svg: '<svg id="ts-dia-x" viewBox="0 0 200 100"><path marker-end="url(#ts-dia-p)"/></svg>', width: 200, height: 100 });
    },
  };
  try {
    const out = build([{ path: 'content/a.mdoc', source }], { site, numbering: { headings: true, figures: 'chapter' }, ...extra });
    return { ...out, calls, html: out.pages.find((p) => p.path).html };
  } finally {
    delete ctx.__host;
  }
}

test('diagramme in beiden ausgaben, mit eigenen ids und nummern', () => {
  const out = run(
    `# Eins\n\nSiehe [](#b).\n\n${F}mermaid {% #a caption="Erstes" %}\nflowchart LR\n${F}\n\n${F}puml {% #b caption="Zweites" width="50%" alt="Beschreibung" %}\nA -> B\n${F}\n\n${F}plantuml\nC -> D\n${F}\n`,
  );
  assert.deepEqual(out.diagnostics, []);
  assert.deepEqual(out.calls.map(([kind, code]) => [kind, code.trim()]), [['mermaid', 'flowchart LR'], ['plantuml', 'A -> B'], ['plantuml', 'C -> D']]);
  assert.deepEqual(Object.keys(out.files), [1, 2, 3].map((n) => `/__sqritto__/diagrams/${n}.svg`));
  has(out.files['/__sqritto__/diagrams/2.svg'], 'id="ts-dia2-x"');
  has(out.files['/__sqritto__/diagrams/2.svg'], 'url(#ts-dia2-p)');

  has(out.html, 'id="ts-dia1-x"');
  has(out.html, 'aria-label="Erstes"');
  has(out.html, 'aria-label="Beschreibung"');
  has(out.html, '<span class="ts-figure__label">Abbildung\u00a01.2:</span> Zweites');
  has(out.html, '<a href="#b" class="ts-ref">Abbildung\u00a01.2</a>');
  assert.equal(out.html.match(/ts-figure__label/g).length, 2);

  has(out.typst, '#ts-diagram(');
  has(out.typst, '/__sqritto__/diagrams/3.svg');
  has(out.typst, '<a:b>');
});

test('fehler im diagramm: zeile im dokument, quelltext bleibt sichtbar, nummern springen nicht', () => {
  const out = run(`# Eins\n\n${F}mermaid {% #a caption="Erstes" %}\nflowchart LR\n  kaputt\n${F}\n\n${F}mermaid {% #b caption="Zweites" %}\nflowchart LR\n${F}\n`);
  assert.deepEqual(
    out.diagnostics.map((d) => [d.line, d.level, d.fatal, d.message]),
    [[5, 'error', true, 'Mermaid-Diagramm ist fehlerhaft: geht nicht']],
  );
  has(out.html, 'kaputt');
  has(out.html, 'Abbildung\u00a01.2:</span> Zweites');
  has(out.typst, '#ts-numbered(kind: image, ');
  has(out.typst, 'kaputt');
});

test('render=false zeigt den quelltext', () => {
  const out = run(`${F}mermaid {% render=false %}\nflowchart LR\n${F}\n`);
  assert.deepEqual([out.calls, out.diagnostics], [[], []]);
  has(out.html, 'flowchart LR');
  has(out.typst, '#ts-code(');
});

test('barrierefreies pdf verlangt alternativtext oder beschriftung', () => {
  const out = run(`${F}mermaid\nflowchart LR\n${F}\n\n${F}mermaid {% caption="Text" %}\nflowchart LR\n${F}\n\n${F}mermaid {% alt="Text" %}\nflowchart LR\n${F}\n`, { requireAlt: 'error' });
  assert.deepEqual(out.diagnostics.map((d) => [d.line, d.level]), [[1, 'error']]);
});
