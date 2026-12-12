import { useCallback, useEffect, useState } from 'react';
import { api } from './ui.jsx';

// Only retain results for the current actor's space and path. Discard the
// previous snapshot if a refresh cannot confirm access.
export function useWorkspaceData(path, interval = 30000, revision) {
  const [snapshot, setSnapshot] = useState({});
  const [refresh, request] = useState(0);
  const reload = useCallback(() => request(n => n + 1), []);
  useEffect(() => {
    if (!path) {
      setSnapshot({});
      return;
    }
    let controller, timer;
    function stop() {
      clearTimeout(timer);
      controller?.abort();
    }
    async function load() {
      stop();
      if (document.hidden) return;
      controller = new AbortController();
      const { signal } = controller;
      try {
        const data = await api(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
        if (!signal.aborted) setSnapshot({ path, data });
      } catch (error) {
        if (!signal.aborted) setSnapshot({ path, error: error.name === 'TimeoutError' ? '加载超时，请重试' : error.message });
      } finally {
        if (!signal.aborted && interval) timer = setTimeout(load, interval);
      }
    }
    load();
    document.addEventListener('visibilitychange', load);
    window.addEventListener('focus', load);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', load);
      window.removeEventListener('focus', load);
    };
  }, [path, interval, refresh, revision]);
  return snapshot.path === path ? { ...snapshot, reload } : { reload };
}

export function useWorkspacePage(path, initial) {
  const [pages, setPages] = useState([]);
  const after = pages.at(-1);
  const state = useWorkspaceData(after && path + '?after=' + encodeURIComponent(after), 0, initial);
  const page = after ? state.data : initial;
  return { page, error: state.error, number: pages.length + 1,
    next: page?.next && (() => setPages([...pages, page.next])),
    previous: after && (() => setPages(pages.slice(0, -1))), reset: () => setPages([]) };
}
