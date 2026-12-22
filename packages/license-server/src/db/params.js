// Placeholders (design D2): the code writes `?` for every dialect. Array parameters are expanded
// here (`IN (?)` with [a, b] → `IN (?, ?)`), the same for every driver, and the PostgreSQL driver
// then numbers the placeholders ($1…$n). The SQL comes only from this package, so a small
// tokenizer that skips quoted text and comments is enough.

/**
 * Calls `onPlaceholder(index)` for every `?` outside string literals, quoted identifiers and
 * comments, and returns the SQL with each `?` replaced by what the callback returned.
 * @param {string} sql
 * @param {(index: number) => string} onPlaceholder
 */
function rewritePlaceholders(sql, onPlaceholder) {
  let out = '';
  let index = 0;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') {
      // Quoted text: doubled quotes escape the quote, and MariaDB also allows a backslash escape.
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === '\\' && c === "'") j += 2;
        else if (sql[j] === c && sql[j + 1] === c) j += 2;
        else if (sql[j] === c) break;
        else j += 1;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const j = end === -1 ? sql.length : end;
      out += sql.slice(i, j);
      i = j;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      const j = end === -1 ? sql.length : end + 2;
      out += sql.slice(i, j);
      i = j;
    } else if (c === '?') {
      out += onPlaceholder(index++);
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return { sql: out, count: index };
}

/**
 * Expands array parameters into one placeholder per element.
 * @param {string} sql
 * @param {unknown[]} [params]
 * @returns {{ sql: string, params: unknown[] }}
 */
export function expandArrays(sql, params = []) {
  if (!params.some(Array.isArray)) {
    countCheck(sql, params);
    return { sql, params };
  }
  const flat = [];
  const result = rewritePlaceholders(sql, (index) => {
    if (index >= params.length) throw new Error(`SQL has more placeholders than parameters: ${sql}`);
    const value = params[index];
    if (!Array.isArray(value)) {
      flat.push(value);
      return '?';
    }
    if (value.length === 0) throw new Error(`empty array for placeholder ${index + 1} in: ${sql}`);
    flat.push(...value);
    return value.map(() => '?').join(', ');
  });
  if (result.count !== params.length) throw new Error(`SQL has ${result.count} placeholders but ${params.length} parameters: ${sql}`);
  return { sql: result.sql, params: flat };
}

function countCheck(sql, params) {
  // Only checked when the SQL actually has parameters: a missing value would otherwise surface
  // as a driver-specific error.
  if (params.length === 0) return;
  const { count } = rewritePlaceholders(sql, () => '?');
  if (count !== params.length) throw new Error(`SQL has ${count} placeholders but ${params.length} parameters: ${sql}`);
}

/** `?` → `$1`, `$2`, … (PostgreSQL). */
export function numberPlaceholders(sql) {
  return rewritePlaceholders(sql, (index) => `$${index + 1}`).sql;
}
