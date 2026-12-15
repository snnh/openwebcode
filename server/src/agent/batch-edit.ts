/**
 * Pi 风格 `edit` 的原子批量替换：所有 `edits[].oldText` 均针对原始文件匹配，
 * 必须各自唯一且互不重叠；全部校验通过后一次性产出新内容，失败时不产生部分写入。
 */
interface BatchEdit {
  oldText: string;
  newText: string;
}

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return count;
    count += 1;
    from = index + needle.length;
  }
}

function lineEndingOf(text: string): "\r\n" | "\n" | "\r" {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const lf = text.match(/(?<!\r)\n/g)?.length ?? 0;
  const cr = text.match(/\r(?!\n)/g)?.length ?? 0;
  if (crlf > 0 && crlf >= lf && crlf >= cr) return "\r\n";
  if (lf > 0 && lf >= cr) return "\n";
  return cr > 0 ? "\r" : "\n";
}

/** 校验并解析模型传来的 edits；形状非法时抛出带下标的消息。 */
function parseBatchEdits(raw: unknown, label: string): BatchEdit[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label}: edits must be a non-empty array of { oldText, newText }`);
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`edits[${index}] must be an object with oldText and newText`);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.oldText !== "string" || typeof record.newText !== "string") {
      throw new Error(`edits[${index}] must contain string oldText and newText`);
    }
    if (record.oldText.length === 0) {
      throw new Error(`edits[${index}].oldText must not be empty`);
    }
    return { oldText: normalizeLf(record.oldText), newText: normalizeLf(record.newText) };
  });
}

/** 对原始内容应用一批非重叠替换；保留 BOM 与常见行尾风格。 */
export function applyBatchEdits(original: string, rawEdits: unknown, label: string): string {
  const edits = parseBatchEdits(rawEdits, label);
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = bom ? original.slice(1) : original;
  const normalized = normalizeLf(source);
  const matches = edits.map((edit, index) => {
    const occurrences = countOccurrences(normalized, edit.oldText);
    if (occurrences === 0) {
      throw new Error(`edits[${index}].oldText was not found in ${label}`);
    }
    if (occurrences > 1) {
      throw new Error(`edits[${index}].oldText occurs ${occurrences} times in ${label}; make it unique`);
    }
    return {
      index,
      start: normalized.indexOf(edit.oldText),
      length: edit.oldText.length,
      newText: edit.newText,
    };
  });
  matches.sort((left, right) => left.start - right.start);
  for (let index = 1; index < matches.length; index += 1) {
    const previous = matches[index - 1]!;
    const current = matches[index]!;
    if (previous.start + previous.length > current.start) {
      throw new Error(`edits[${previous.index}] and edits[${current.index}] overlap in ${label}`);
    }
  }
  let output = "";
  let cursor = 0;
  for (const match of matches) {
    output += normalized.slice(cursor, match.start) + match.newText;
    cursor = match.start + match.length;
  }
  output += normalized.slice(cursor);
  if (output === normalized) {
    throw new Error(`${label}: edits made no changes`);
  }
  const eol = lineEndingOf(source);
  if (eol !== "\n") output = output.replace(/\n/g, eol);
  return bom + output;
}
