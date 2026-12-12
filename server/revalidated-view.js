import { createHmac } from 'node:crypto';
import { audit, withSession } from './core.js';

// A validator describes one authorized JSON response on one session and URL.
// Never use it as authorization, or short-circuit a query based on a resource
// version. Grants, upstream documents and member rights can change in place.
export function readView(action, resolve) {
  return (req, res) => {
    const view = withSession(req, () => {
      const { data, event } = resolve(req);
      const body = JSON.stringify(data);
      const token = createHmac('sha256', req.sessionDigest)
        .update(req.originalUrl).update('\0').update(body).digest('hex');
      const tag = '"' + token + '"';
      if (req.get('If-None-Match') === tag) return { tag };
      if (action) audit(req, action, event);
      return { tag, body };
    });
    // The application keeps Cache-Control: no-store. Only the open view in
    // the signed-in tab holds a validator. No HTTP cache needs the body.
    res.set('ETag', view.tag);
    if (view.body === undefined) return res.status(304).end();
    res.type('application/json').send(view.body);
  };
}

// Preserve the audit policy of existing session-protected JSON routes.
export function pollingView(resolve) {
  return readView(null, req => ({ data: resolve(req) }));
}
