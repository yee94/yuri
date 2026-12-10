import { parse as parseYaml } from 'yaml';

export function parseSkillMarkdown(source: string) {
  const normalized = source.replace(/\r\n?/g, '\n');
  const end = normalized.startsWith('---\n') ? normalized.indexOf('\n---', 3) : -1;
  const metadata = end === -1 ? {} : parseYaml(normalized.slice(4, end)) ?? {};
  return {
    metadata: metadata as Record<string, unknown>,
    content: (end === -1 ? normalized : normalized.slice(end + 4)).trim(),
  };
}
