// Lädt die gebündelte Engine wie im Programm (ohne Node-Module) für die Tests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../dist/engine.js', import.meta.url), 'utf8');
export const ctx = { console };
vm.createContext(ctx);
vm.runInContext(code + ';globalThis.SqrittoEngine = SqrittoEngine;', ctx);
export const E = ctx.SqrittoEngine;

export const callout = {
  name: 'callout',
  attributes: { type: { type: 'String', default: 'note' }, title: { type: 'String' } },
  html: '<div class="ts-callout ts-callout--{{type}}">{{#title}}<p class="ts-callout__title">{{title}}</p>{{/title}}{{{children}}}</div>',
};

export function build(pages, extra = {}) {
  return JSON.parse(E.buildJson(JSON.stringify({ pages, components: [callout], targets: { typst: true, html: true }, ...extra })));
}

export const has = (hay, needle) => assert.ok(hay.includes(needle), `erwartet:\n${needle}\n\nin:\n${hay}`);
