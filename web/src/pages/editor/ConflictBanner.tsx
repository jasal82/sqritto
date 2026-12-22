import { GitCompare, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { basename } from '../../lib/format';
import { t } from '../../lib/i18n';
import { toast } from '../../lib/store';
import { Button, Dialog } from '../../ui';
import { DiffView } from './DiffView';
import { conflictTexts, removed, resolveConflict, tabOwns, useEditor } from './store';

/** Hinweis über dem Editor, wenn eine Datei zugleich an anderer Stelle geändert wurde. */
export function ConflictBanner() {
  const path = useEditor((s) => Object.keys(s.conflicts).find((p) => s.active && tabOwns(s.active, p)));
  const kind = useEditor((s) => (path ? s.conflicts[path] : undefined));
  const [compare, setCompare] = useState<{ old: string; new: string } | null>(null);
  if (!path) return null;

  const resolve = (keep: 'mine' | 'theirs') => {
    setCompare(null);
    void resolveConflict(path, keep);
  };
  const choices = (
    <>
      <Button size="sm" onClick={() => resolve('theirs')}>
        {t('Andere Fassung übernehmen')}
      </Button>
      <Button size="sm" onClick={() => resolve('mine')}>
        {t('Meine Fassung speichern')}
      </Button>
    </>
  );

  return (
    <div className="ed-conflict" role="alert">
      <TriangleAlert aria-hidden />
      <div className="ed-conflict__text">
        <strong>
          {kind === 'deleted'
            ? t('{path} wurde an anderer Stelle gelöscht oder umbenannt.', { path })
            : t('{path} wurde an anderer Stelle geändert.', { path })}
        </strong>
        <span>{t('Deine Änderungen sind noch nicht gespeichert.')}</span>
      </div>
      <div className="ed-conflict__actions">
        {kind === 'deleted' ? (
          <>
            <Button size="sm" onClick={() => removed(path)}>
              {t('Verwerfen und schließen')}
            </Button>
            <Button size="sm" onClick={() => resolve('mine')}>
              {t('Datei wieder anlegen')}
            </Button>
          </>
        ) : (
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<GitCompare />}
              onClick={() =>
                void conflictTexts(path)
                  .then(setCompare)
                  .catch((e) => toast.error(t('Datei konnte nicht geöffnet werden'), e))
              }
            >
              {t('Vergleichen')}
            </Button>
            {choices}
          </>
        )}
      </div>
      <Dialog
        open={!!compare}
        onOpenChange={(o) => !o && setCompare(null)}
        title={basename(path)}
        description={t('Unterschiede zwischen den beiden Fassungen · {path}', { path })}
        size="wide"
        footer={choices}
      >
        <DiffView path={path} data={compare} labels={[t('Andere Fassung'), t('Meine Fassung')]} />
      </Dialog>
    </div>
  );
}
