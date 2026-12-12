export interface SessionTaskExecution {
  kind?: undefined;
  prompt: string;
  providerID: string;
  modelID: string;
  agent?: string;
  variant?: string;
  goalEnabled?: boolean;
  reuseSession?: boolean;
}

export function parseScheduledCommandPrompt(prompt: string): { command: string; arguments: string } | null {
  if (typeof prompt !== 'string') return null;
  const trimmed = prompt.trim();
  if (!trimmed.startsWith('/')) return null;
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
  const [head, ...tail] = firstLine.split(/\s+/);
  const commandName = (head ?? '').slice(1).trim();
  if (!commandName) return null;
  return { command: commandName, arguments: tail.join(' ').trim() };
}

export function generateLegacyTaskScript(execution: SessionTaskExecution, projectId: string): string {
  const { prompt, providerID, modelID, agent, variant, goalEnabled, reuseSession } = execution;
  const slash = parseScheduledCommandPrompt(prompt);
  const command = slash ? { name: slash.command, arguments: slash.arguments }
    : goalEnabled ? { name: 'goal', arguments: prompt } : null;
  const promptOptions = reuseSession ? `...(session.reused ? { model${agent ? ', agent' : ''} } : {}), ` : '';
  const lines = [
    `const model = ${JSON.stringify({ providerID, modelID, ...(variant ? { variant } : {}) })};`,
    ...(agent ? [`const agent = ${JSON.stringify(agent)};`] : []),
    'const session = await yuri.sessions.create({',
    `  project: ${JSON.stringify(projectId)},`,
    '  model,',
    ...(agent ? ['  agent,'] : []),
    ...(reuseSession ? ['  reuse: run.state.lastSessionId ?? undefined,', '  reuseFallback: true,'] : []),
    '});',
    ...(reuseSession ? ['run.state.lastSessionId = session.sessionID;'] : []),
    '',
    ...(command
      ? [`const command = ${JSON.stringify(command)};`, 'return await yuri.sessions.command(session.sessionID, command, { wait: true });']
      : [`const prompt = ${JSON.stringify(prompt)};`, `return await yuri.sessions.prompt(session.sessionID, prompt, { ${promptOptions}wait: true });`]),
  ];
  return lines.join('\n');
}
