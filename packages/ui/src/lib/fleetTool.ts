/** Display metadata only. Read a bounded prefix, even when the remote command returned megabytes. */
export function fleetToolTarget(name: string, input: Record<string, unknown>, output: string): string | undefined {
    const direct = /^(?:host[_-](?:read|write|edit|grep|exec)|remote[_-]delegat(?:e|ion_(?:status|cancel)))$/.test(name);
    const shell = !direct && /^(?:bash|shell|cmd|terminal)$/.test(name) && typeof input.command === 'string'
        && /(?:^|[\\/])fleet\.mjs["']?\s/.test(input.command.slice(0, 1024));
    if (!direct && !shell) return;
    const prefix = output.slice(0, 2048);
    const match = /^\s*\{\s*(?:"delegation"\s*:\s*\{\s*)?"hostId"\s*:\s*"swarm:[^"\\]+"\s*,\s*"hostName"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(prefix);
    if (match) {
        try {
            const target: string = JSON.parse(match[1]);
            return target.replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 128) || undefined;
        } catch { return; }
    }
    if (direct && typeof input.host === 'string' && input.host.startsWith('swarm:')) return input.host.slice(6, 134) || undefined;
    if (shell && typeof input.command === 'string') {
        const call = input.command.slice(0, 4096);
        if (/\b(?:host-(?:read|write|edit|grep|exec)|delegate)\b/.test(call)) {
            return /"host"\s*:\s*"swarm:([\w.-]{1,128})"/.exec(call)?.[1];
        }
    }
}
