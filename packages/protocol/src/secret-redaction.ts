/**
 * Redaction for provider text a bridge captures and serves over HTTP.
 *
 * Bridges require a per-process bearer token and restrict browser origins.
 * Redaction remains a second layer of defence: authenticated snapshot consumers
 * still should not receive credentials embedded in provider diagnostics.
 *
 * One pass, by *shape*: a bearer token, an `sk-`/`ghp_` style key, URL userinfo
 * or a query-string credential embedded in free text — typically an MCP server's
 * startup error, which is the single most likely place for a real token to
 * surface. Used by the Codex bridge (engine diagnostics) and the Claude bridge
 * (MCP server errors). Structured payloads should go through allowlists that
 * drop unknown fields instead of trying to redact them.
 *
 * Best-effort. It exists to stop the common cases leaving the process, not to
 * make an untrusted reader safe.
 */

/** Applied in order; earlier rules consume the text later ones would match. */
const TEXT_RULES: Array<{ pattern: RegExp; replacement: string }> = [
  // scheme://user:password@host — the password is the point, but the username is
  // identity, so both go. Only start at the beginning of a scheme-character
  // run: retrying at every character makes a long non-URL run quadratic.
  {
    pattern: /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi,
    replacement: "$1[redacted]@",
  },
  // Query credentials and OAuth state/code in a URL or a log line containing one.
  {
    pattern:
      /([?&](?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|auth|authorization|token|secret|password|passwd|signature|sig|key|state|code)=)[^&\s"'`]+/gi,
    replacement: "$1[redacted]",
  },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "Bearer [redacted]" },
  { pattern: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, replacement: "Basic [redacted]" },
  // JWTs: three base64url segments. Matched before the generic key rules so a
  // token in an `Authorization:` header line is not partially replaced.
  {
    pattern: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g,
    replacement: "[redacted]",
  },
  // Orkestrator's own bridge and agent-tools tokens. A token cut by `tail -c`
  // may have lost its prefix, and no shape rule can catch that.
  { pattern: /\bok[ab]_[A-Za-z0-9_-]{16,}/g, replacement: "[redacted]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}/g, replacement: "[redacted]" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replacement: "[redacted]" },
  { pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}/g, replacement: "[redacted]" },
  { pattern: /\bxox[baprse]-[A-Za-z0-9-]{8,}/g, replacement: "[redacted]" },
  { pattern: /\bAKIA[0-9A-Z]{12,}/g, replacement: "[redacted]" },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}/g, replacement: "[redacted]" },
  /**
   * `api_key: "…"`, `OPENAI_API_KEY=…`, `password: …` in prose or a config dump.
   *
   * The leading `(?:[A-Za-z0-9]+[_-])*` matters: `\bAPI_KEY` never matches inside
   * `OPENAI_API_KEY`, because `_` is a word character and there is no boundary
   * before `API`. The lookbehind prevents retrying at every hyphen in a
   * long identifier run (quadratic on a failed match). Leading hyphens retain
   * command-line flag redaction. The lookahead keeps this
   * from swallowing an auth *scheme* whose
   * token an earlier rule has already replaced, and `&` is excluded from the
   * value so it stops at the end of one query parameter. A value in single or
   * double quotes is taken whole, spaces included, up to its quote or the end
   * of the line when a cut removed the quote.
   */
  {
    pattern:
      /(?<![A-Za-z0-9_-])(-*\b(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|passphrase|authorization))(["']?\s*[:=]\s*)(?!["']?(?:Bearer\b|Basic\b|\[redacted\]))(?:"[^"\r\n]{6,}"?|'[^'\r\n]{6,}'?|[^\s"',;)&]{6,})/gi,
    replacement: "$1$2[redacted]",
  },
  /**
   * Portable pairing and session credentials, node-link proofs, client grants
   * and provider keys with nothing around them to go on.
   *
   * After the assignment rule, so `LIN_API_KEY=…` or `XAI-API-KEY: …` keeps
   * its name for that rule instead of a prefix rule consuming it first.
   * Case-sensitive, word-bounded and with realistic minimum lengths, so a
   * path such as `.grok/xai-api-key` or an alias such as `xai-grok` survives.
   */
  {
    pattern: /\b(?:orkpair_|orkworker_|orklink_)[A-Za-z0-9_-]{16,}/g,
    replacement: "[redacted]",
  },
  { pattern: /\bokg_[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})?/g, replacement: "[redacted]" },
  { pattern: /\btskey-[a-z]+-[A-Za-z0-9-]{8,}/g, replacement: "[redacted]" },
  { pattern: /\bxai-[A-Za-z0-9]{20,}/g, replacement: "[redacted]" },
  { pattern: /\blin_api_[A-Za-z0-9]{20,}/g, replacement: "[redacted]" },
];

/** Redacts credential-shaped substrings from one string. */
export function redactSecrets(value: string): string {
  let result = value;
  for (const rule of TEXT_RULES) {
    // A fresh RegExp per call: the module-level literals carry /g state.
    result = result.replace(new RegExp(rule.pattern.source, rule.pattern.flags), rule.replacement);
  }
  return result;
}

/** Names whose value is a credential, at the end of a header, flag or variable name. */
const LONG_SECRET_NAME =
  "[\\w.-]*(?:password|passwd|passphrase|secret|token|cookie|credentials?|authorization|api[_-]?key|access[_-]?key|private[_-]?key)";
/** As a flag or variable, the short names count too, as a word of their own. */
const SHELL_SECRET_NAME = `(?:${LONG_SECRET_NAME}|(?:[\\w.-]*[_-])?(?:pass|pwd|auth|pat))`;
/**
 * One shell word, in any mix of quoted and bare parts. A quote that never
 * closes runs to the end: the text may have been cut inside it.
 */
const SHELL_WORD =
  "(?:'[^']*(?:'|$)|\"(?:\\\\[^]|[^\"\\\\])*(?:\"|\\\\?$)|\\\\[^]|[^\\s'\"\\\\;|&])+";

const SHELL_RULES: Array<[RegExp, (match: string, ...groups: string[]) => string]> = [
  // `-H "Cookie: …"`, `-H 'X-Api-Key: …'`: a header runs to its closing quote.
  [
    new RegExp(`(["'])(${LONG_SECRET_NAME})\\s*:\\s*(?:(?!\\1)[^])*(?:\\1|$)`, "gi"),
    (_match, quote, name) => `${quote}${name}: [redacted]${quote}`,
  ],
  // `"password": "…"` in a request body, with or without escaped quotes.
  [
    new RegExp(
      `(\\\\?["']${SHELL_SECRET_NAME}\\\\?["']\\s*:\\s*)(?:\\\\"(?:(?!\\\\")[^])*(?:\\\\"|$)|"(?:\\\\[^]|[^"\\\\])*(?:"|\\\\?$)|'[^']*(?:'|$)|[^\\s,}"'\\\\]+)`,
      "gi",
    ),
    (_match, name) => `${name}[redacted]`,
  ],
  // `PASSWORD='…' check`, `--password=…`.
  [
    new RegExp(`(?<![\\w.-])(-{0,2}${SHELL_SECRET_NAME}=)${SHELL_WORD}`, "gi"),
    (_match, name) => `${name}[redacted]`,
  ],
  // `--password …`. A following flag means this one takes no value.
  [
    new RegExp(`(?<![\\w.-])(--?${SHELL_SECRET_NAME}\\s+)(?!-)${SHELL_WORD}`, "gi"),
    (_match, name) => `${name}[redacted]`,
  ],
  // `curl -u user:password`, `--user=…`. Without a colon it names no password.
  [
    new RegExp(`(?<!\\S)(-u\\s*|--(?:proxy-)?user(?:\\s+|=))(${SHELL_WORD})`, "gi"),
    (match, flag, value) => (value!.includes(":") ? `${flag}[redacted]` : match),
  ],
  // Tools whose one-letter flag is a password: `-p` means something else elsewhere.
  [
    new RegExp(
      `(\\b(?:sshpass|login)\\b[^|;&]{0,500}?\\s-p\\s*|\\b(?:mysql|mariadb)[\\w-]*\\b[^|;&]{0,500}?\\s-p(?=\\S)|\\bredis-cli\\b[^|;&]{0,500}?\\s-a\\s*)${SHELL_WORD}`,
      "gi",
    ),
    (_match, before) => `${before}[redacted]`,
  ],
];

/**
 * Redacts credentials given to a command as arguments, variables, headers or
 * request bodies. They have no shape of their own, so {@link redactSecrets}
 * misses them; the name or flag before them gives them away. For text that
 * holds command lines: in plain prose it may hide an ordinary word.
 */
export function redactShellSecrets(value: string): string {
  return SHELL_RULES.reduce((text, [pattern, replace]) => text.replace(pattern, replace), value);
}
