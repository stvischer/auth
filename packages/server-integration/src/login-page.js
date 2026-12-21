// The minimal, themable login form served at /auth/authorize (design D13).
import { escapeHtml } from './http-util.js';

const DEFAULT_CSS = `
  body { font-family: system-ui, sans-serif; background: #f4f5f7; margin: 0; display: grid; place-items: center; min-height: 100vh; color: #1d2330; }
  main { background: #fff; padding: 2rem; border-radius: 10px; box-shadow: 0 2px 12px rgb(0 0 0 / 0.08); width: min(22rem, 90vw); }
  h1 { font-size: 1.25rem; margin: 0 0 1.25rem; }
  label { display: block; font-size: 0.875rem; margin: 0.75rem 0 0.25rem; }
  input { width: 100%; box-sizing: border-box; padding: 0.55rem 0.6rem; border: 1px solid #c5cad3; border-radius: 6px; font-size: 1rem; }
  button { margin-top: 1.25rem; width: 100%; padding: 0.6rem; border: 0; border-radius: 6px; background: #2457d6; color: #fff; font-size: 1rem; cursor: pointer; }
  .error { background: #fdecec; color: #8a1c1c; padding: 0.6rem 0.75rem; border-radius: 6px; font-size: 0.875rem; }
  .notice { background: #fff6df; color: #6b4a00; padding: 0.6rem 0.75rem; border-radius: 6px; font-size: 0.875rem; margin-bottom: 0.5rem; }
  img { max-width: 100%; max-height: 3rem; margin-bottom: 1rem; }
`;

/**
 * @param {{ requestId: string, csrf: string, error?: string, username?: string, offline: boolean,
 *           theme: { title?: string, css?: string, logoUrl?: string } }} p
 */
export function renderLoginForm({ requestId, csrf, error, username = '', offline, theme }) {
  const title = theme.title ?? 'Sign in';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>${DEFAULT_CSS}${theme.css ?? ''}</style></head>
<body><main>
${theme.logoUrl ? `<img src="${escapeHtml(theme.logoUrl)}" alt="">` : ''}
<h1>${escapeHtml(title)}</h1>
${offline ? '<p class="notice" role="status">Limited mode: the central login service is unreachable. Users who have signed in here before can still sign in.</p>' : ''}
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/auth/authorize" autocomplete="on">
  <input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <label for="username">E-mail</label>
  <input id="username" name="username" type="email" autocomplete="username" required autofocus value="${escapeHtml(username)}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit">Sign in</button>
</form>
</main></body></html>`;
}

export function renderErrorPage(title, message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>${DEFAULT_CSS}</style></head><body><main><h1>${escapeHtml(title)}</h1><p class="error">${escapeHtml(message)}</p></main></body></html>`;
}
