import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { build, callout, has } from './engine.mjs';

const element = (name) => ({
  ...JSON.parse(readFileSync(new URL(`../../assets/components/${name}/component.json`, import.meta.url), 'utf8')),
  html: readFileSync(new URL(`../../assets/components/${name}/template.html`, import.meta.url), 'utf8'),
});
const components = [callout, element('figure'), element('cards'), element('card')];
const site = { title: 'T', lang: 'de', staticBase: '_static/', extraCss: [], extraJs: [], preview: false };
const chapters = { headings: true, figures: 'chapter' };
const run = (pages, extra = {}) =>
  build(
    Object.entries(pages).map(([name, source]) => ({ path: `content/${name}.mdoc`, source })),
    { components, site, numbering: chapters, ...extra },
  );

test('nummern je kapitel, verweise auch voraus und auf andere seiten', () => {
  const out = run({
    a: '# Start\n\nSiehe [](#arch), [](b.mdoc#preise), [](b.mdoc#details) und [](b.mdoc).\n\n![Plan](/x.png "Architektur") {% #arch width="60%" %}\n\n{% figure #zwei src="/y.png" caption="Zweite" /%}\n',
    b: '# Preise\n\n{% table #preise caption="Unsere Preise" %}\n| A |\n|---|\n| 1 |\n{% /table %}\n\n## Details\n\n{% figure src="/z.png" caption="Dritte" /%}\n\nZurück zu [](a.mdoc#zwei).\n',
  });
  assert.deepEqual(out.diagnostics, []);
  const [a, b] = out.pages.filter((p) => p.path).map((p) => p.html);
  has(a, '<a href="#arch" class="ts-ref">Abbildung\u00a01.1</a>, <a href="b.html#preise" class="ts-ref">Tabelle\u00a02.1</a>');
  has(a, '<a href="b.html#details" class="ts-ref">Abschnitt\u00a02.1</a> und <a href="b.html" class="ts-ref">Abschnitt\u00a02</a>');
  has(a, '<figure class="ts-figure" id="arch"><img src="x.png" alt="Plan" loading="lazy" style="width:60%"><figcaption><span class="ts-figure__label">Abbildung\u00a01.1:</span> Architektur</figcaption></figure>');
  has(a, '<span class="ts-figure__label">Abbildung\u00a01.2:</span> Zweite');
  has(a, 'id="zwei"');
  // Die eigene Kennung der Tabelle hat Vorrang vor der automatischen der Überschrift.
  has(b, '<h1 id="preise-1"><span class="ts-secno">2</span> Preise');
  has(b, '<figure class="ts-figure ts-figure--table" id="preise"><figcaption><span class="ts-figure__label">Tabelle\u00a02.1:</span> Unsere Preise</figcaption><div class="ts-table-wrap"><table>');
  has(b, '<h2 id="details"><span class="ts-secno">2.1</span> Details');
  has(b, '<span class="ts-figure__label">Abbildung\u00a02.1:</span> Dritte');
  has(b, '<a href="a.html#zwei" class="ts-ref">Abbildung\u00a01.2</a>');

  has(out.typst, '#ts-ref(<a:arch>)[Abbildung\u00a01.1];, #ts-ref(<b:preise>)[Tabelle\u00a02.1];, #ts-ref(<b:details>)[„Details“]; und #ts-ref(<b:');
  has(out.typst, '#ts-figure(path("/x.png"), alt: "Plan", caption: [Architektur], width: 60%) <a:arch>');
  has(out.typst, 'caption: "Zweite") <a:zwei>');
  has(out.typst, '#ts-table-figure(caption: [Unsere Preise])[\n  #ts-table(');
});

test('durchgehende nummern, andere sprachen, ohne abschnittsnummern', () => {
  const pages = {
    a: '# One\n\n![x](/x.png "First") {% #first %}\n\nSee [](#first), [](b.mdoc#two) and [](b.mdoc#third).\n',
    b: '# Two\n\n![x](/x.png "Second")\n\n![x](/x.png) {% #third %}\n',
  };
  const en = run(pages, { site: { ...site, lang: 'en' }, numbering: { headings: false, figures: 'document' } });
  assert.deepEqual(en.diagnostics, []);
  has(en.pages.find((p) => p.slug === 'a').html, 'Figure\u00a01</a>, <a href="b.html#two" class="ts-ref">“Two”</a> and <a href="b.html#third" class="ts-ref">Figure\u00a03</a>');
  has(en.pages.find((p) => p.slug === 'a').html, '<h1 id="one">One');
  // Nur Kennung, keine Beschriftung: Die Nummer steht allein unter der Abbildung.
  has(en.pages.find((p) => p.slug === 'b').html, '<figcaption><span class="ts-figure__label">Figure\u00a03</span></figcaption>');
  has(en.typst, 'alt: "x", caption: []) <b:third>');

  const fr = run(pages, { site: { ...site, lang: 'fr' }, numbering: { headings: true, figures: 'document' } });
  has(fr.pages.find((p) => p.slug === 'a').html, 'Fig.\u00a01</a>, <a href="b.html#two" class="ts-ref">Chapitre\u00a02</a>');
  has(fr.pages.find((p) => p.slug === 'a').html, '<span class="ts-figure__label">Fig.\u00a01.\u00a0–</span> First');
});

test('zählung wie in typst: ohne nummer, übersprungene ebenen, kapitel ohne nummer', () => {
  const out = run({ a: '# A\n\n### Tief\n\n# Vorwort {% .unnumbered %}\n\n## B\n\n![x](/x.png "X") {% #x %}\n\n# C\n\n## D\n' });
  const numbers = out.outline[0].headings.map((h) => h.number ?? '-');
  assert.deepEqual(numbers, ['1', '1.0.1', '-', '1.1', '2', '2.1']);
  assert.deepEqual(out.pages.find((p) => p.path).figures, [{ kind: 'figure', id: 'x', label: 'Abbildung 1.1', caption: 'X', line: 9 }]);
});

test('elemente mit kennung sind auch im pdf ein sprungziel', () => {
  const out = run({
    a: '# A\n\n[Hinweis](#wichtig), [Absatz](#absatz), [Liste](#liste)\n\n{% callout #wichtig %}\nText\n{% /callout %}\n\nEin Absatz. {% #absatz %}\n\n- eins\n- zwei\n{% #liste %}\n\n{% cards %}\n{% card #karte title="K" %}\n![x](/x.png "In Karte") {% #inkarte %}\n{% /card %}\n{% /cards %}\n\n[](#inkarte)\n',
  });
  has(out.typst, '#link(<a:wichtig>)[Hinweis];');
  has(out.typst, '] <a:wichtig>');
  has(out.typst, 'Ein Absatz. <a:absatz>');
  has(out.typst, '#ts-ref(<a:inkarte>)[Abbildung\u00a01.1];');
  // Karten werden als Argumente übergeben und tragen selbst kein Label.
  assert.ok(!out.typst.includes('<a:karte>'), out.typst);
});

test('verweise ohne ziel oder nummer', () => {
  const out = run({
    a: '# A\n\nText mit [](#fehlt).\n\n{% callout #kasten %}\nX\n{% /callout %}\n\nSiehe [](#kasten) und [](nope.mdoc).\n\n![x](/x.png "1") {% #doppelt %}\n\n![x](/x.png "2") {% #doppelt %}\n\n[](https://example.org)\n',
  });
  assert.deepEqual(
    out.diagnostics.map((d) => [d.line, d.level, d.message]),
    [
      [13, 'warning', 'Die Kennung „doppelt“ ist auf dieser Seite schon vergeben. Verweise führen zum anderen Element.'],
      [9, 'warning', '„#kasten“ hat keine Nummer, auf die verwiesen werden kann. Gib dem Verweis einen Text: [Text](#kasten).'],
      [3, 'warning', 'Verweisziel „#fehlt“ wurde nicht gefunden.'],
      [9, 'warning', 'Verweisziel „nope.mdoc“ wurde nicht gefunden.'],
    ],
  );
  const html = out.pages.find((p) => p.path).html;
  has(html, 'class="ts-broken-link">#fehlt</a>');
  has(html, '<a href="#kasten">#kasten</a>');
  has(html, 'rel="noopener noreferrer">https://example.org</a>');
  assert.equal(html.match(/id="doppelt"/g).length, 1);
});
