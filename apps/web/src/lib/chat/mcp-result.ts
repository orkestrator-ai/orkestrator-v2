function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Providers wrap an MCP result differently; find the tool's own JSON object. */
function unwrapResult(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 3) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (record(item) && item.type === "text" && typeof item.text === "string") {
        const parsed = parseJsonText(item.text);
        const unwrapped = parsed === undefined ? null : unwrapResult(parsed, depth + 1);
        if (unwrapped) return unwrapped;
      }
    }
    return null;
  }
  if (!record(value) || value.isError === true) return null;
  if (record(value.structuredContent)) return value.structuredContent;
  if (Array.isArray(value.content)) return unwrapResult(value.content, depth + 1);
  return value;
}

/** Parsed JSON text, or undefined when it is not JSON. */
export function parseJsonText(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function mcpResult(output: string | undefined): Record<string, unknown> | null {
  return output ? unwrapResult(parseJsonText(output)) : null;
}
