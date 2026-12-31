import { shake } from 'radashi';

export type ParsedSshCommand = {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
};

export type SshCommandParseErrorCode =
  | 'command_required'
  | 'command_invalid'
  | 'command_unterminated_quote'
  | 'command_missing_option_value'
  | 'command_unsupported_option'
  | 'command_extra_arguments'
  | 'host_required'
  | 'host_invalid'
  | 'host_option_injection'
  | 'user_invalid'
  | 'user_option_injection'
  | 'port_invalid'
  | 'identity_file_invalid'
  | 'proxy_jump_invalid'
  | 'proxy_jump_option_injection';

export type SshCommandParseResult =
  | { ok: true; value: ParsedSshCommand }
  | { ok: false; code: SshCommandParseErrorCode; message: string };

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const WHITESPACE_RE = /\s/;
const DIGITS_ONLY_RE = /^\d+$/;

function validateTokenField(
  raw: unknown,
  field: 'host' | 'user',
): { ok: true; value?: string } | { ok: false; code: SshCommandParseErrorCode; field: string; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    const code = field === 'host' ? 'host_invalid' : 'user_invalid';
    return { ok: false, code, field, message: `Invalid ${field}.` };
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    const code = field === 'host' ? 'host_invalid' : 'user_invalid';
    return { ok: false, code, field, message: `${field} must not contain control characters.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (WHITESPACE_RE.test(trimmed)) {
    const code = field === 'host' ? 'host_invalid' : 'user_invalid';
    return { ok: false, code, field, message: `${field} must not contain whitespace.` };
  }
  if (trimmed.startsWith('-')) {
    const code = field === 'host' ? 'host_option_injection' : 'user_option_injection';
    return { ok: false, code, field, message: `${field} must not start with "-".` };
  }
  if (trimmed.length > 255) {
    const code = field === 'host' ? 'host_invalid' : 'user_invalid';
    return { ok: false, code, field, message: `${field} is too long.` };
  }
  return { ok: true, value: trimmed };
}

function validateProxyJump(
  raw: unknown,
): { ok: true; value?: string } | { ok: false; code: SshCommandParseErrorCode; field: string; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, code: 'proxy_jump_invalid', field: 'proxyJump', message: 'Invalid ProxyJump.' };
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, code: 'proxy_jump_invalid', field: 'proxyJump', message: 'ProxyJump must not contain control characters.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (WHITESPACE_RE.test(trimmed)) {
    return { ok: false, code: 'proxy_jump_invalid', field: 'proxyJump', message: 'ProxyJump must not contain whitespace.' };
  }
  const hops = trimmed.split(',');
  for (const hop of hops) {
    if (!hop) {
      return { ok: false, code: 'proxy_jump_invalid', field: 'proxyJump', message: 'ProxyJump contains an empty jump target.' };
    }
    if (hop.startsWith('-')) {
      return { ok: false, code: 'proxy_jump_option_injection', field: 'proxyJump', message: 'ProxyJump target must not start with "-".' };
    }
  }
  return { ok: true, value: trimmed };
}

const SSH_BOOLEAN_FLAGS = new Set(Array.from('46AaCfGgKkMNnqsTtVvXxYy'));
const SSH_VALUE_FLAGS = new Set(['p', 'l', 'i', 'J', 'o']);
const SAFE_IGNORED_SSH_OPTIONS = new Set([
  'addkeystoagent',
  'addressfamily',
  'batchmode',
  'canonicalizehostname',
  'checkhostip',
  'ciphers',
  'compression',
  'connecttimeout',
  'controlmaster',
  'controlpath',
  'controlpersist',
  'forwardagent',
  'gssapiauthentication',
  'hashknownhosts',
  'hostkeyalgorithms',
  'identitiesonly',
  'ipqos',
  'kexalgorithms',
  'loglevel',
  'macs',
  'passwordauthentication',
  'preferredauthentications',
  'pubkeyacceptedalgorithms',
  'pubkeyacceptedkeytypes',
  'pubkeyauthentication',
  'sendenv',
  'serveralivecountmax',
  'serveraliveinterval',
  'setenv',
  'stricthostkeychecking',
  'tcpkeepalive',
  'userknownhostsfile',
  'visualhostkey',
]);

function tokenizeSshCommand(
  input: string,
): { ok: true; tokens: string[] } | { ok: false; code: SshCommandParseErrorCode; message: string } {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (WHITESPACE_RE.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!;
      if (WHITESPACE_RE.test(next) || next === '"' || next === "'") {
        current += next;
        inToken = true;
        i += 1;
        continue;
      }
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return {
      ok: false,
      code: 'command_unterminated_quote',
      message: 'SSH command has an unterminated quote.',
    };
  }
  if (inToken) tokens.push(current);
  return { ok: true, tokens };
}

function parseStrictPortToken(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !DIGITS_ONLY_RE.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return parsed >= 1 && parsed <= 65535 ? parsed : null;
}

function parseSshDestinationToken(
  token: string,
):
  | { ok: true; host: string; user?: string; port?: number }
  | { ok: false; code: SshCommandParseErrorCode; message: string } {
  let target = token.trim();
  if (!target) {
    return { ok: false, code: 'host_required', message: 'Host is required.' };
  }

  const hasScheme = /^ssh:\/\//i.test(target);
  if (hasScheme) {
    target = target.slice('ssh://'.length);
    if (!target || /[/?#]/.test(target)) {
      return { ok: false, code: 'host_invalid', message: 'Invalid ssh:// destination.' };
    }
  }

  let user: string | undefined;
  const atIdx = target.lastIndexOf('@');
  if (atIdx !== -1) {
    const rawUser = target.slice(0, atIdx);
    const rawHostPart = target.slice(atIdx + 1);
    if (!rawUser) {
      return { ok: false, code: 'user_invalid', message: 'User before "@" is empty.' };
    }
    if (!rawHostPart) {
      return { ok: false, code: 'host_required', message: 'Host after "@" is empty.' };
    }
    user = rawUser;
    target = rawHostPart;
  }

  let host = target;
  let port: number | undefined;

  if (target.startsWith('[')) {
    const closeIdx = target.indexOf(']');
    if (closeIdx <= 1) {
      return { ok: false, code: 'host_invalid', message: 'Invalid bracketed IPv6 host.' };
    }
    host = target.slice(1, closeIdx);
    const rest = target.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) {
        return { ok: false, code: 'host_invalid', message: 'Invalid host suffix after "]".' };
      }
      const parsedPort = parseStrictPortToken(rest.slice(1));
      if (parsedPort === null) {
        return { ok: false, code: 'port_invalid', message: 'SSH port must be an integer between 1 and 65535.' };
      }
      port = parsedPort;
    }
  } else {
    const firstColon = target.indexOf(':');
    const lastColon = target.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      const hostPart = target.slice(0, firstColon);
      const portPart = target.slice(firstColon + 1);
      if (!hostPart) {
        return { ok: false, code: 'host_required', message: 'Host is required.' };
      }
      const parsedPort = parseStrictPortToken(portPart);
      if (parsedPort === null) {
        return { ok: false, code: 'port_invalid', message: 'SSH port must be an integer between 1 and 65535.' };
      }
      host = hostPart;
      port = parsedPort;
    }
  }

  return { ok: true, host, ...(user ? { user } : {}), ...(port !== undefined ? { port } : {}) };
}

export function parseSshCommand(raw: string): SshCommandParseResult {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'command_required', message: 'SSH command is required.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: 'command_required', message: 'SSH command is required.' };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'command_invalid',
      message: 'SSH command must be a single line without control characters.',
    };
  }

  const normalized = trimmed.replace(/^\$\s+(?=(?:[^\s]*[/\\])?ssh(?:\.exe)?(?:\s|$))/i, '');
  const tokenized = tokenizeSshCommand(normalized);
  if (!tokenized.ok) return tokenized;

  let tokens = tokenized.tokens;
  if (tokens.length === 0) {
    return { ok: false, code: 'command_required', message: 'SSH command is required.' };
  }
  if (/^(?:.*[/\\])?ssh(?:\.exe)?$/i.test(tokens[0]!)) {
    tokens = tokens.slice(1);
  }
  if (tokens.length === 0) {
    return { ok: false, code: 'host_required', message: 'Host is required.' };
  }

  let optionUser: string | undefined;
  let optionPort: number | undefined;
  let identityFile: string | undefined;
  let proxyJump: string | undefined;
  let destinationToken: string | undefined;
  let endOfOptions = false;

  const applyOptionValue = (
    flag: string,
    value: string,
  ): { ok: true } | { ok: false; code: SshCommandParseErrorCode; message: string } => {
    if (flag === 'p') {
      const parsedPort = parseStrictPortToken(value);
      if (parsedPort === null) {
        return { ok: false, code: 'port_invalid', message: 'SSH port must be an integer between 1 and 65535.' };
      }
      optionPort = parsedPort;
      return { ok: true };
    }
    if (flag === 'l') {
      optionUser = value;
      return { ok: true };
    }
    if (flag === 'i') {
      identityFile = value;
      return { ok: true };
    }
    if (flag === 'J') {
      proxyJump = value;
      return { ok: true };
    }
    if (flag === 'o') {
      const trimmedOpt = value.trim();
      const match = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s)\s*(.+)$/.exec(trimmedOpt);
      if (!match) {
        return { ok: false, code: 'command_unsupported_option', message: `Unsupported SSH option: -o ${value}` };
      }
      const key = match[1]!.toLowerCase();
      const optValue = match[2]!.trim().replace(/^(['"])(.*)\1$/, '$2');
      if (key === 'port') {
        const parsedPort = parseStrictPortToken(optValue);
        if (parsedPort === null) {
          return { ok: false, code: 'port_invalid', message: 'SSH port must be an integer between 1 and 65535.' };
        }
        optionPort = parsedPort;
        return { ok: true };
      }
      if (key === 'user') {
        optionUser = optValue;
        return { ok: true };
      }
      if (key === 'identityfile') {
        identityFile = optValue;
        return { ok: true };
      }
      if (key === 'proxyjump') {
        if (optValue.toLowerCase() !== 'none') {
          proxyJump = optValue;
        }
        return { ok: true };
      }
      if (SAFE_IGNORED_SSH_OPTIONS.has(key)) {
        return { ok: true };
      }
      return {
        ok: false,
        code: 'command_unsupported_option',
        message: `Unsupported SSH option: -o ${match[1]}`,
      };
    }
    return { ok: false, code: 'command_unsupported_option', message: `Unsupported SSH option: -${flag}` };
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!endOfOptions && token === '--') {
      endOfOptions = true;
      continue;
    }

    if (!endOfOptions && token.startsWith('-') && token.length > 1) {
      if (token.startsWith('--')) {
        return {
          ok: false,
          code: 'command_unsupported_option',
          message: `Unsupported SSH option: ${token}`,
        };
      }

      const flags = token.slice(1);
      for (let j = 0; j < flags.length; j += 1) {
        const ch = flags[j]!;
        if (SSH_BOOLEAN_FLAGS.has(ch)) {
          continue;
        }
        if (SSH_VALUE_FLAGS.has(ch)) {
          const attached = flags.slice(j + 1);
          let val: string;
          if (attached.length > 0) {
            val = attached;
          } else if (i + 1 < tokens.length) {
            val = tokens[i + 1]!;
            i += 1;
          } else {
            return {
              ok: false,
              code: 'command_missing_option_value',
              message: `Option -${ch} requires a value.`,
            };
          }
          const applied = applyOptionValue(ch, val);
          if (!applied.ok) return applied;
          break;
        }
        return {
          ok: false,
          code: 'command_unsupported_option',
          message: `Unsupported SSH option: -${ch}`,
        };
      }
      continue;
    }

    if (destinationToken !== undefined) {
      return {
        ok: false,
        code: 'command_extra_arguments',
        message: 'Extra remote command arguments are not supported.',
      };
    }
    destinationToken = token;
  }

  if (!destinationToken) {
    return { ok: false, code: 'host_required', message: 'Host is required.' };
  }

  const parsedDest = parseSshDestinationToken(destinationToken);
  if (!parsedDest.ok) return parsedDest;

  const hostCheck = validateTokenField(parsedDest.host, 'host');
  if (!hostCheck.ok) {
    return {
      ok: false,
      code: hostCheck.code as SshCommandParseErrorCode,
      message: hostCheck.message,
    };
  }
  if (!hostCheck.value) {
    return { ok: false, code: 'host_required', message: 'Host is required.' };
  }

  const finalUser = parsedDest.user ?? optionUser;
  const userCheck = validateTokenField(finalUser, 'user');
  if (!userCheck.ok) {
    return {
      ok: false,
      code: userCheck.code as SshCommandParseErrorCode,
      message: userCheck.message,
    };
  }

  let validatedIdentityFile: string | undefined;
  if (identityFile !== undefined) {
    if (CONTROL_CHARS_RE.test(identityFile)) {
      return {
        ok: false,
        code: 'identity_file_invalid',
        message: 'IdentityFile must not contain control characters.',
      };
    }
    const trimmedIdentity = identityFile.trim();
    if (trimmedIdentity.startsWith('-')) {
      return {
        ok: false,
        code: 'identity_file_invalid',
        message: 'IdentityFile must not start with "-".',
      };
    }
    if (trimmedIdentity.length > 0) validatedIdentityFile = trimmedIdentity;
  }

  const proxyJumpCheck = validateProxyJump(proxyJump);
  if (!proxyJumpCheck.ok) {
    return {
      ok: false,
      code: proxyJumpCheck.code as SshCommandParseErrorCode,
      message: proxyJumpCheck.message,
    };
  }

  const finalPort = optionPort ?? parsedDest.port;

  const value: ParsedSshCommand = shake({
    host: hostCheck.value,
    ...(userCheck.value ? { user: userCheck.value } : {}),
    ...(finalPort !== undefined ? { port: finalPort } : {}),
    ...(validatedIdentityFile ? { identityFile: validatedIdentityFile } : {}),
    ...(proxyJumpCheck.value ? { proxyJump: proxyJumpCheck.value } : {}),
  });

  return { ok: true, value };
}
