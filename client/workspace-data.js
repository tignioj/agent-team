import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './ui.jsx';

// A paged chat can keep its composer mounted while loading history. Only
// query parameters may differ. Never carry a page across rooms or spaces.
function sameView(previous, path, retainPage) {
  return previous === path || (retainPage && path && previous?.split('?')[0] === path.split('?')[0]);
}

export function useWorkspaceData(path, interval = 30000, revision, { delay = 0, retainOnOutage, retainPage } = {}) {
  const [snapshot, setSnapshot] = useState({});
  const view = useRef(null);
  const [refresh, request] = useState(0);
  const reload = useCallback(options => {
    // After a one-time value is issued its metadata may already have been
    // revoked elsewhere, returning to the exact pre-issue representation.
    if (options?.force === true) view.current = null;
    request(n => n + 1);
  }, []);
  useEffect(() => {
    if (view.current?.path !== path) view.current = null;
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
      let current;
      try {
        current = await api(path, { view, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
        if (!signal.aborted) setSnapshot(previous =>
          previous.path === path && previous.data === current && !previous.error ? previous : { path, data: current });
      } catch (error) {
        if (signal.aborted) return;
        view.current = null;
        // Retry a revoked path on an explicit refresh or a foreground event,
        // without repeatedly logging the same refusal on an idle page.
        poll = ![401, 403, 404].includes(error.status);
        const message = error.name === 'TimeoutError' ? '加载超时，请重试' : error.message;
        const outage = !error.status || error.status >= 500;
        setSnapshot(previous => {
          const keep = outage && sameView(previous.path, path, retainPage) && previous.data && retainOnOutage?.(previous.data);
          return { path: keep ? previous.path : path, status: error.status, error: message, data: keep ? previous.data : undefined };
        });
      } finally {
        if (poll && !signal.aborted && interval) {
          timer = setTimeout(load, typeof interval === 'function' ? interval(current) : interval);
        }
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
  }, [path, interval, refresh, revision, delay, retainOnOutage, retainPage]);
  return sameView(snapshot.path, path, retainPage) ? { ...snapshot, reload } : { reload };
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
