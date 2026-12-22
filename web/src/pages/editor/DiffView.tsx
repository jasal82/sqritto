import { useEffect, useMemo, useRef } from 'react';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { MergeView } from '@codemirror/merge';
import { markdown } from '@codemirror/lang-markdown';
import { editorTheme, highlight } from '../../editor/theme';
import { typstStreamLanguage } from '../../editor/typst';

/** Stellt zwei Fassungen einer Datei nebeneinander (nur lesend). */
export function DiffView({ path, data, labels }: { path: string; data: { old: string; new: string } | null; labels: [string, string] }) {
  const host = useRef<HTMLDivElement>(null);
  const lang = useMemo(() => {
    if (/\.(mdoc|md)$/.test(path)) return [markdown()];
    if (path.endsWith('.typ')) return [typstStreamLanguage];
    return [];
  }, [path]);

  useEffect(() => {
    if (!data || !host.current) return;
    const ext = [editorTheme, highlight, EditorView.editable.of(false), EditorState.readOnly.of(true), EditorView.lineWrapping, ...lang];
    const mv = new MergeView({
      a: { doc: data.old, extensions: ext },
      b: { doc: data.new, extensions: ext },
      parent: host.current,
      collapseUnchanged: { margin: 3, minSize: 6 },
      gutter: true,
    });
    return () => mv.destroy();
  }, [data, lang]);

  return (
    <div className="diff">
      <div className="diff__legend">
        <span>{labels[0]}</span>
        <span>{labels[1]}</span>
      </div>
      {data ? (
        <div ref={host} className="diff__view" />
      ) : (
        <div className="gitpanel__loading">
          <span className="spinner" />
        </div>
      )}
    </div>
  );
}
