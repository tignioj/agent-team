import { useEffect } from 'react';
import { api } from './ui.jsx';

export function usePreview({ resource, result, ready, path, query, setResult, setError }) {
  useEffect(() => {
    if (!result?.preview_ms) return;
    const timer = setTimeout(() => { setResult(null); setError('临时预览已过期'); }, result.preview_ms);
    return () => clearTimeout(timer);
  }, [result, setResult, setError]);
  useEffect(() => {
    if (!ready || !result?.preview_ms) return;
    const controller = new AbortController();
    const validate = () => {
      if (document.hidden) return;
      api(path + '/' + result.id + '/preview?' + query, { signal: controller.signal }).catch(() => {
        if (!controller.signal.aborted) {
          setResult(null);
          setError('临时预览已过期或无法复核资料权限，已关闭预览。');
        }
      });
    };
    validate();
    const timer = setInterval(validate, 30000);
    document.addEventListener('visibilitychange', validate);
    window.addEventListener('focus', validate);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', validate);
      window.removeEventListener('focus', validate);
    };
  }, [resource, result, ready, path, query, setResult, setError]);
}
