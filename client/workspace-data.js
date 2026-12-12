import { useCallback, useEffect, useState } from 'react';
import { api } from './ui.jsx';

// Only retain results for the current actor's space and path. A local editor
// may keep a draft through a temporary outage, never after an access denial.
export function useWorkspaceData(path, interval = 30000, revision, { delay = 0, retainOnOutage } = {}) {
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
      let poll = true;
      try {
        const data = await api(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
        if (!signal.aborted) setSnapshot({ path, data });
      } catch (error) {
        if (signal.aborted) return;
        // Retry a revoked path on an explicit refresh or a foreground event,
        // without repeatedly logging the same refusal on an idle page.
        poll = ![401, 403, 404].includes(error.status);
        const message = error.name === 'TimeoutError' ? '加载超时，请重试' : error.message;
        const outage = !error.status || error.status >= 500;
        setSnapshot(previous => {
          const keep = outage && previous.path === path && previous.data && retainOnOutage?.(previous.data);
          return { path, status: error.status, error: message, data: keep ? previous.data : undefined };
        });
      } finally {
        if (poll && !signal.aborted && interval) timer = setTimeout(load, interval);
      }
    }
    function restore(event) {
      if (event.persisted) load();
    }
    if (delay) timer = setTimeout(load, delay);
    else load();
    document.addEventListener('visibilitychange', load);
    window.addEventListener('focus', load);
    window.addEventListener('pageshow', restore);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', load);
      window.removeEventListener('focus', load);
      window.removeEventListener('pageshow', restore);
    };
  }, [path, interval, refresh, revision, delay, retainOnOutage]);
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
