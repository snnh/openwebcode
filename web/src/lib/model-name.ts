/**
 * 模型短名：去掉 provider 路径前缀、日期后缀与 `claude-` 厂商前缀，仍超长则中间省略。
 * - `anthropic/claude-sonnet-4-5-20250929` → `sonnet-4-5`
 * - `claude-opus-4-1-20250805` → `opus-4-1`
 * - `gpt-5.1-codex` → `gpt-5.1-codex`（其余厂商前缀保留：去掉后只剩「5.1」失去辨识度）
 * 完整 id 由调用方放在 title / 弹层标题里。
 */
export function shortModelName(model: string | undefined, maxLength = 18): string {
  if (!model) return "";
  let name = model.trim();
  const slash = name.lastIndexOf("/");
  if (slash >= 0 && slash < name.length - 1) name = name.slice(slash + 1);
  name = name.replace(/-\d{6,8}$/, "").replace(/^claude-/, "");
  if (name.length <= maxLength) return name;
  // 中间省略：保留首尾各半（模型名的辨识度在首尾，如 sonnet-4-5 / codex）
  const head = Math.ceil((maxLength - 1) / 2);
  const tail = maxLength - 1 - head;
  return `${name.slice(0, head)}…${name.slice(name.length - tail)}`;
}
