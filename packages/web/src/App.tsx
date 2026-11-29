import { useCallback, useEffect, useState } from 'react';
import { api, takeToken } from './api.js';
import { initialLang, saveLang, translate, type Key, type Lang } from './i18n.js';
import { Layout, type Page } from './Layout.js';
import { targetProfile } from './model.js';
import { ReleaseDiff } from './ReleaseDiff.js';
import { Inspector } from './Inspector.js';
import { LocalSchema } from './LocalSchema.js';
import { SyncDialog } from './SyncDialog.js';
import type { Info } from './types.js';
import { Message, Loader } from './ui.js';

const pageOf = (path: string): Page => (path.startsWith('/inspector') ? 'inspector' : path.startsWith('/schema') ? 'schema' : 'diff');

export function App() {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const [page, setPage] = useState<Page>(() => pageOf(location.pathname));
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const t = useCallback((key: Key, params?: Record<string, string | number>) => translate(lang, key, params), [lang]);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  useEffect(() => {
    const onPop = () => setPage(pageOf(location.pathname));
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    void takeToken().then(setToken);
  }, []);
  useEffect(() => {
    if (token) api.get<Info>('/api/info').then(setInfo, (e: Error) => setError(e.message));
  }, [token]);

  const setLang = (l: Lang) => {
    saveLang(l);
    setLangState(l);
  };
  const go = (p: Page) => {
    history.pushState(null, '', p === 'diff' ? '/' : `/${p}`);
    setPage(p);
  };

  let content;
  if (token === undefined) content = <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  else if (!token) content = <Message title={t('errorTitle')} text={t('tokenMissing')} />;
  else if (error) content = <Message title={t('errorTitle')} text={error} />;
  else if (!info) content = <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  // the working copy is viewable before the first export
  else if (page === 'schema' && (info.latest || info.schemaWorking)) content = <LocalSchema info={info} t={t} />;
  else if (!info.latest) content = <Message title={t('errorTitle')} text={t('noManifest')} />;
  else if (page === 'diff') content = <ReleaseDiff info={info} t={t} profile={targetProfile(info.profiles)} />;
  else content = <Inspector info={info} t={t} initialRight={targetProfile(info.profiles)} onSync={setSyncing} reloadKey={reloadKey} />;

  return (
    <Layout t={t} lang={lang} setLang={setLang} page={page} go={go} project={info?.project ?? null}>
      {content}
      {syncing && (
        <SyncDialog
          profile={syncing}
          t={t}
          onClose={() => setSyncing(null)}
          onDone={() => {
            setSyncing(null);
            setReloadKey((k) => k + 1);
          }}
        />
      )}
    </Layout>
  );
}
