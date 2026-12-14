/**
 * How an environment's display name is stored. Browser-safe: the settings
 * dialog compares and advances its form against the stored form, so a name
 * the backend slugifies does not look like a change on the next save.
 */
export function slugify(value: string, fallback: string, maxLength = 0): string {
  let out = "";
  let lastHyphen = false;

  for (const char of value) {
    if (/^[a-zA-Z0-9_]$/.test(char)) {
      out += char.toLowerCase();
      lastHyphen = false;
    } else if (char === "-" || char === " " || char === "." || char === "/") {
      if (!lastHyphen && out.length > 0) {
        out += "-";
        lastHyphen = true;
      }
    }
  }

  out = out.replace(/^-+/, "").replace(/-+$/, "");
  if (maxLength > 0 && out.length > maxLength) {
    out = out.slice(0, maxLength).replace(/-+$/, "");
  }
  return out || fallback;
}

/** The stored form of an environment name. */
export function sanitizeEnvironmentName(value: string): string {
  return slugify(value, "env", 100);
}
