/** Only the reserved provider IDs identify external terminals. OpenCode role names are opaque. */
export function terminalForProvider(providerID?: string): string {
  return providerID?.startsWith('yuri-cli-') ? providerID.slice('yuri-cli-'.length) : 'opencode';
}

export const isDelegationPrompt = (text: string) => /^\s*\/\u2003?delegate(?:\s|$)/u.test(text);
