// Small helpers shared by the route modules.

export const now = () => Date.now();
export const DAY = 24 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Ids are UUIDs made by the client, so a retried request can't create a duplicate.
export const isId = (v) => typeof v === 'string' && UUID_RE.test(v);

// One line of text, at most `max` characters.
export const cleanText = (v, max) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, max);
// Multi-line text, at most `max` characters.
export const cleanBody = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').slice(0, max);

export function bad(res, msg = 'Bad request', code = 400) {
  return res.status(code).json({ error: msg });
}

// Note and calendar colors. Keep in step with COLORS in public/ui.js and the
// .c-* classes in public/styles.css.
export const COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
