export type JsonObject = Record<string, unknown>;

/** Every JSON object found in model output, best guess last: fenced blocks and prose are fine. */
export function findJsonObjects(text: string): JsonObject[] {
  const found: JsonObject[] = [];
  for (let start = text.indexOf('{'); start !== -1; ) {
    const end = matchBrace(text, start);
    let parsed: unknown;
    if (end !== -1) {
      try {
        parsed = JSON.parse(text.slice(start, end + 1));
      } catch {
        parsed = undefined;
      }
    }
    if (parsed !== null && typeof parsed === 'object') {
      found.push(parsed as JsonObject);
      start = text.indexOf('{', end + 1);
    } else {
      start = text.indexOf('{', start + 1);
    }
  }
  return found;
}

/** The last JSON object that `accept` can turn into a value. Throws the last rejection otherwise. */
export function parseLastJson<T>(text: string, accept: (value: JsonObject) => T): T {
  let problem: unknown = new Error('No JSON object in the reply');
  for (const candidate of findJsonObjects(text).reverse()) {
    try {
      return accept(candidate);
    } catch (error) {
      problem = error;
    }
  }
  throw problem;
}

export function optionalString(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' || /^(null|none|n\/?a|unknown)$/i.test(text) ? undefined : text;
}

function matchBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}
