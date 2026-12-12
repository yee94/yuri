const identifier = /^[A-Za-z_$][\w$]*$/;
export const validPluginToolSegment = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim()) && !/[\x00-\x1f]/.test(value) &&
  value !== '__proto__' && value !== 'constructor' && value !== 'prototype';

const member = (value: string) => identifier.test(value) ? `.${value}` : `[${JSON.stringify(value)}]`;
export const scriptPluginNamespace = (pluginId: string) => `plugins${member(pluginId)}`;

export function scriptPluginToolName(pluginId: string, tool: string): string {
  if (!validPluginToolSegment(pluginId) || !validPluginToolSegment(tool)) throw new Error('Invalid plugin tool namespace');
  return `${scriptPluginNamespace(pluginId)}${member(tool)}`;
}

export function scriptPluginPath(name: string): [string, string] | undefined {
  if (!/^plugins[.\[]/.test(name)) return undefined;
  const parts = [...name.slice('plugins'.length).matchAll(/\.([A-Za-z_$][\w$]*)|\[("(?:[^"\\]|\\.)*")\]/g)]
    .map((part) => part[1] ?? JSON.parse(part[2]!) as string);
  if (parts.length !== 2) return undefined;
  const [pluginId, tool] = parts as [string, string];
  return validPluginToolSegment(pluginId) && validPluginToolSegment(tool) && scriptPluginToolName(pluginId, tool) === name
    ? [pluginId, tool] : undefined;
}
