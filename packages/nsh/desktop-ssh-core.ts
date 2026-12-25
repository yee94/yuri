import { host } from 'nsh';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { clamp, shake } from 'radashi';
import { effectiveLocale, t } from './i18n';
import { record } from './model';
import { native } from './runtime';

export const DEFAULT_SSH_PORT = 22;
export const DEFAULT_SSH_REMOTE_PORT = 3456;

export type SshHostConfig = {
  id: string;
  label: string;
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  remotePort?: number;
  sshConfigAlias?: string;
  autoUpgrade?: boolean;
  createdAt: number;
  updatedAt: number;
};

export type SshConnectionPhase =
  | 'disconnected'
  | 'connecting'
  | 'bootstrapping'
  | 'tunneling'
  | 'probing'
  | 'connected'
  | 'error';

export type SshUpdateChannel = 'stable' | 'beta';

export type SshUpdateMethod = 'portable' | 'host-update' | 'npm';

export type SshBackgroundUpdateState =
  | 'checking'
  | 'running'
  | 'restarting'
  | 'succeeded'
  | 'failed';

export type SshBackgroundUpdateStatus = {
  state: SshBackgroundUpdateState;
  from?: string;
  to?: string;
  method?: SshUpdateMethod;
  progress?: number;
  error?: string;
};

export type SshHostStatus = {
  id: string;
  phase: SshConnectionPhase;
  localPort?: number;
  localUrl?: string;
  connectionId?: string;
  error?: string;
  remoteVersion?: string;
  targetVersion?: string;
  updateAvailable?: boolean;
  backgroundUpdate?: SshBackgroundUpdateStatus;
  updatedAt: number;
};

export type SshConfigDiscoveryEntry = {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
};

export type SshHostDraft = {
  id?: string;
  label?: string;
  host: string;
  user?: string;
  port?: number | string;
  identityFile?: string;
  proxyJump?: string;
  remotePort?: number | string;
  sshConfigAlias?: string;
  autoUpgrade?: boolean;
};

export type SshValidationErrorCode =
  | 'host_required'
  | 'host_invalid'
  | 'host_option_injection'
  | 'user_invalid'
  | 'user_option_injection'
  | 'proxy_jump_invalid'
  | 'proxy_jump_option_injection'
  | 'identity_file_invalid'
  | 'label_invalid'
  | 'alias_invalid'
  | 'id_invalid'
  | 'port_invalid'
  | 'remote_port_invalid'
  | 'ssh_relay_forbidden';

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

export type ValidatedSshHostInput = {
  id?: string;
  label: string;
  host: string;
  user?: string;
  port: number;
  identityFile?: string;
  proxyJump?: string;
  remotePort: number;
  sshConfigAlias?: string;
  autoUpgrade: boolean;
};

export type SshValidationResult =
  | { ok: true; value: ValidatedSshHostInput }
  | { ok: false; code: SshValidationErrorCode; field: string; message: string };

export type SshConnectOptions = {
  password?: string;
  select?: boolean;
  reuseIfConnected?: boolean;
  timeoutMs?: number;
};

export type SshConnectResult = {
  status: SshHostStatus;
  connectionId?: string;
  connection?: unknown;
  runtimeScope?: unknown;
  snapshot?: unknown;
};

export type SshCheckUpdateResult = {
  status?: SshHostStatus;
  remoteVersion?: string;
  targetVersion?: string;
  updateAvailable: boolean;
  method?: SshUpdateMethod | 'none';
  supported: boolean;
  reason?: string;
};

export type SshUpgradeOptions = {
  targetVersion?: string;
  channel?: SshUpdateChannel;
};

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const WHITESPACE_RE = /\s/;
const DIGITS_ONLY_RE = /^\d+$/;
const FORBIDDEN_RELAY_KEYS = [
  'relay',
  'relayUrl',
  'relayURL',
  'relayHost',
  'relayToken',
  'useRelay',
  'viaRelay',
] as const;

const VALID_PHASES = new Set<SshConnectionPhase>([
  'disconnected',
  'connecting',
  'bootstrapping',
  'tunneling',
  'probing',
  'connected',
  'error',
]);

const VALID_UPDATE_STATES = new Set<SshBackgroundUpdateState>([
  'checking',
  'running',
  'restarting',
  'succeeded',
  'failed',
]);

const VALID_UPDATE_METHODS = new Set<SshUpdateMethod>([
  'portable',
  'host-update',
  'npm',
]);

function hasForbiddenRelayField(raw: Record<string, unknown>): boolean {
  for (const key of FORBIDDEN_RELAY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const value = raw[key];
    if (value !== undefined && value !== null && value !== false && value !== '') {
      return true;
    }
  }
  if (typeof raw.transport === 'string' && raw.transport.trim().toLowerCase() === 'relay') {
    return true;
  }
  return false;
}

function parsePortValue(raw: unknown, fallback: number): number | null {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    if (!DIGITS_ONLY_RE.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return parsed >= 1 && parsed <= 65535 ? parsed : null;
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return null;
    return raw >= 1 && raw <= 65535 ? raw : null;
  }
  return null;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalPort(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  return value >= 1 && value <= 65535 ? value : undefined;
}

function optionalTimestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function validateTokenField(
  raw: unknown,
  field: 'host' | 'user' | 'sshConfigAlias' | 'id',
): { ok: true; value?: string } | { ok: false; code: SshValidationErrorCode; field: string; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    const code =
      field === 'host'
        ? 'host_invalid'
        : field === 'user'
          ? 'user_invalid'
          : field === 'sshConfigAlias'
            ? 'alias_invalid'
            : 'id_invalid';
    return { ok: false, code, field, message: `Invalid ${field}.` };
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    const code =
      field === 'host'
        ? 'host_invalid'
        : field === 'user'
          ? 'user_invalid'
          : field === 'sshConfigAlias'
            ? 'alias_invalid'
            : 'id_invalid';
    return { ok: false, code, field, message: `${field} must not contain control characters.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (WHITESPACE_RE.test(trimmed)) {
    const code =
      field === 'host'
        ? 'host_invalid'
        : field === 'user'
          ? 'user_invalid'
          : field === 'sshConfigAlias'
            ? 'alias_invalid'
            : 'id_invalid';
    return { ok: false, code, field, message: `${field} must not contain whitespace.` };
  }
  if (field !== 'id' && trimmed.startsWith('-')) {
    const code =
      field === 'host'
        ? 'host_option_injection'
        : field === 'user'
          ? 'user_option_injection'
          : 'alias_invalid';
    return { ok: false, code, field, message: `${field} must not start with "-".` };
  }
  if (trimmed.length > 255) {
    const code =
      field === 'host'
        ? 'host_invalid'
        : field === 'user'
          ? 'user_invalid'
          : field === 'sshConfigAlias'
            ? 'alias_invalid'
            : 'id_invalid';
    return { ok: false, code, field, message: `${field} is too long.` };
  }
  return { ok: true, value: trimmed };
}

function validateProxyJump(
  raw: unknown,
): { ok: true; value?: string } | { ok: false; code: SshValidationErrorCode; field: string; message: string } {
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

export function validateSshHostInput(input: SshHostDraft | Record<string, unknown>): SshValidationResult {
  const raw = record(input);
  if (hasForbiddenRelayField(raw)) {
    return {
      ok: false,
      code: 'ssh_relay_forbidden',
      field: 'relay',
      message: 'SSH hosts must connect directly over an SSH tunnel and cannot use relay.',
    };
  }

  const idCheck = validateTokenField(raw.id, 'id');
  if (!idCheck.ok) return idCheck;

  const hostCheck = validateTokenField(raw.host, 'host');
  if (!hostCheck.ok) return hostCheck;
  if (!hostCheck.value) {
    return { ok: false, code: 'host_required', field: 'host', message: 'Host is required.' };
  }

  const userCheck = validateTokenField(raw.user, 'user');
  if (!userCheck.ok) return userCheck;

  const proxyJumpCheck = validateProxyJump(raw.proxyJump);
  if (!proxyJumpCheck.ok) return proxyJumpCheck;

  const aliasCheck = validateTokenField(raw.sshConfigAlias, 'sshConfigAlias');
  if (!aliasCheck.ok) return aliasCheck;

  let identityFile: string | undefined;
  if (raw.identityFile !== undefined && raw.identityFile !== null) {
    if (typeof raw.identityFile !== 'string' || CONTROL_CHARS_RE.test(raw.identityFile)) {
      return {
        ok: false,
        code: 'identity_file_invalid',
        field: 'identityFile',
        message: 'IdentityFile must not contain control characters.',
      };
    }
    const trimmedIdentity = raw.identityFile.trim();
    if (trimmedIdentity.startsWith('-')) {
      return {
        ok: false,
        code: 'identity_file_invalid',
        field: 'identityFile',
        message: 'IdentityFile must not start with "-".',
      };
    }
    if (trimmedIdentity.length > 0) identityFile = trimmedIdentity;
  }

  let label = hostCheck.value;
  if (raw.label !== undefined && raw.label !== null) {
    if (typeof raw.label !== 'string' || CONTROL_CHARS_RE.test(raw.label)) {
      return {
        ok: false,
        code: 'label_invalid',
        field: 'label',
        message: 'Label must not contain control characters.',
      };
    }
    const trimmedLabel = raw.label.trim();
    if (trimmedLabel.length > 0) label = trimmedLabel;
  }

  const port = parsePortValue(raw.port, DEFAULT_SSH_PORT);
  if (port === null) {
    return {
      ok: false,
      code: 'port_invalid',
      field: 'port',
      message: 'SSH port must be an integer between 1 and 65535.',
    };
  }

  const remotePort = parsePortValue(raw.remotePort, DEFAULT_SSH_REMOTE_PORT);
  if (remotePort === null) {
    return {
      ok: false,
      code: 'remote_port_invalid',
      field: 'remotePort',
      message: 'Remote port must be an integer between 1 and 65535.',
    };
  }

  const autoUpgrade = raw.autoUpgrade !== false;

  const value: ValidatedSshHostInput = shake({
    ...(idCheck.value ? { id: idCheck.value } : {}),
    label,
    host: hostCheck.value,
    ...(userCheck.value ? { user: userCheck.value } : {}),
    port,
    identityFile: identityFile || undefined,
    ...(proxyJumpCheck.value ? { proxyJump: proxyJumpCheck.value } : {}),
    remotePort,
    ...(aliasCheck.value ? { sshConfigAlias: aliasCheck.value } : {}),
    autoUpgrade,
  });

  return { ok: true, value };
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

function quoteSshArg(value: string): string {
  if (/[\s"'\\]/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

export function formatSshCommandFromDraft(
  input: Pick<SshHostDraft, 'host' | 'user' | 'port' | 'identityFile' | 'proxyJump'>,
): string {
  const hostValue = typeof input.host === 'string' ? input.host.trim() : '';
  if (!hostValue) return '';

  const userValue = typeof input.user === 'string' ? input.user.trim() : '';
  const destination = userValue ? `${userValue}@${hostValue}` : hostValue;
  const parts = ['ssh', destination];

  const portValue = parsePortValue(input.port, DEFAULT_SSH_PORT);
  if (portValue !== null && portValue !== DEFAULT_SSH_PORT) {
    parts.push('-p', String(portValue));
  }

  const identityValue = typeof input.identityFile === 'string' ? input.identityFile.trim() : '';
  if (identityValue) {
    parts.push('-i', quoteSshArg(identityValue));
  }

  const proxyJumpValue = typeof input.proxyJump === 'string' ? input.proxyJump.trim() : '';
  if (proxyJumpValue) {
    parts.push('-J', proxyJumpValue);
  }

  return parts.join(' ');
}

export function looksLikeSshCommand(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:\$\s+)?(?:[^\s]*[/\\])?ssh(?:\.exe)?\s+/i.test(trimmed)) return true;
  if (/^ssh:\/\//i.test(trimmed)) return true;
  if (WHITESPACE_RE.test(trimmed)) return true;
  if (trimmed.includes('@')) return true;
  if (/^\[[^\]]+\]:\d+$/.test(trimmed)) return true;
  const firstColon = trimmed.indexOf(':');
  if (firstColon > 0 && firstColon === trimmed.lastIndexOf(':') && DIGITS_ONLY_RE.test(trimmed.slice(firstColon + 1))) {
    return true;
  }
  return false;
}

export function formatSshTargetSummary(
  hostConfig: Pick<SshHostConfig, 'host' | 'user' | 'port' | 'remotePort'>,
): string {
  const hostValue = hostConfig.host.trim();
  const formattedHost =
    hostValue.includes(':') && !hostValue.startsWith('[') ? `[${hostValue}]` : hostValue;
  const userPrefix = hostConfig.user?.trim() ? `${hostConfig.user.trim()}@` : '';
  const sshPort = optionalPort(hostConfig.port) ?? DEFAULT_SSH_PORT;
  const remotePort = optionalPort(hostConfig.remotePort) ?? DEFAULT_SSH_REMOTE_PORT;
  return `${userPrefix}${formattedHost}:${sshPort} -> :${remotePort}`;
}

export function resolveSshHostId(
  target:
    | string
    | { id?: string | null; sshHostId?: string | null; transport?: string | null }
    | null
    | undefined,
): string | null {
  if (!target) return null;
  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (!trimmed.startsWith('ssh:')) return null;
    const id = trimmed.slice('ssh:'.length).trim();
    return id.length > 0 ? id : null;
  }
  const explicit = typeof target.sshHostId === 'string' ? target.sshHostId.trim() : '';
  if (explicit) return explicit;
  const connId = typeof target.id === 'string' ? target.id.trim() : '';
  if (connId.startsWith('ssh:')) {
    const id = connId.slice('ssh:'.length).trim();
    return id.length > 0 ? id : null;
  }
  return null;
}

export function isSshPhaseBusy(phase: SshConnectionPhase | undefined | null): boolean {
  return phase === 'connecting' || phase === 'bootstrapping' || phase === 'tunneling' || phase === 'probing';
}

export function isSshPhaseConnected(phase: SshConnectionPhase | undefined | null): boolean {
  return phase === 'connected';
}

export function isSshBackgroundUpdateBusy(
  update: SshBackgroundUpdateStatus | undefined | null,
): boolean {
  return (
    update?.state === 'checking' ||
    update?.state === 'running' ||
    update?.state === 'restarting'
  );
}

export function sshPhaseLabelKey(phase: SshConnectionPhase | undefined | null): I18nKey {
  switch (phase) {
    case 'connecting':
      return 'desktopHostSwitcher.sshPhase.connectingSsh';
    case 'bootstrapping':
      return 'desktopHostSwitcher.sshPhase.startingServer';
    case 'tunneling':
      return 'desktopHostSwitcher.sshPhase.forwardingPorts';
    case 'probing':
      return 'desktopHostSwitcher.sshPhase.probingRemote';
    case 'connected':
      return 'desktopHostSwitcher.status.connected';
    case 'error':
      return 'desktopHostSwitcher.sshPhase.error';
    case 'disconnected':
    default:
      return 'assistants.channels.status.disconnected';
  }
}

export function sshPhaseLabel(phase: SshConnectionPhase | undefined | null): string {
  return t(sshPhaseLabelKey(phase));
}

export function extractSshErrorCode(error: unknown): string {
  if (typeof error === 'string') return error.trim();
  if (error instanceof Error) return error.message.trim();
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message.trim();
  }
  return '';
}

export function isSshAuthErrorCode(raw: string | undefined | null): boolean {
  const code = typeof raw === 'string' ? raw.trim() : '';
  return code === 'auth_required' || code === 'unlock_failed';
}

export function formatSshErrorMessage(raw: string | undefined | null): string {
  const code = typeof raw === 'string' ? raw.trim() : '';
  if (!code) return t('settings.remoteInstances.sidebar.toast.connectFailed');
  if (code === 'auth_required') {
    return t('mobile.connect.error.authRequired');
  }
  if (code === 'unlock_failed') {
    return t('mobile.connect.error.passwordFailed');
  }
  if (code === 'ssh_tunnel_timeout') {
    return t('desktopHostSwitcher.sshError.timeout.title');
  }
  if (code === 'ssh_health_probe_failed' || code === 'ssh_bootstrap_yuri_binary_missing') {
    return t('desktopHostSwitcher.sshError.serverStart.title');
  }
  if (code === 'ssh_host_not_found' || code === 'invalid_ssh_host') {
    return t('desktopHostSwitcher.state.instanceUnreachable');
  }
  if (code === 'ssh_not_connected') {
    return t('mobile.connect.error.sshNotConnected');
  }
  if (
    code === 'ssh_tunnel_closed' ||
    code.startsWith('ssh_process_exited_') ||
    code.startsWith('ssh_spawn_failed')
  ) {
    return t('desktopHostSwitcher.sshError.sshUnreachable.title');
  }
  return t('settings.remoteInstances.sidebar.toast.connectFailed');
}

export function formatSshVersion(version: string | undefined | null): string {
  const trimmed = typeof version === 'string' ? version.trim() : '';
  if (!trimmed) return '';
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

function isZhLocale(): boolean {
  try {
    return effectiveLocale().toLowerCase().startsWith('zh');
  } catch {
    return false;
  }
}

export function formatSshUpdateSummary(status: SshHostStatus | undefined | null): string {
  if (!status) return '';
  const zh = isZhLocale();
  const bg = status.backgroundUpdate;
  const current = formatSshVersion(bg?.from ?? status.remoteVersion);
  const target = formatSshVersion(bg?.to ?? status.targetVersion);

  if (bg) {
    switch (bg.state) {
      case 'checking':
        return current
          ? zh
            ? `${current} · 正在检查远端更新`
            : `${current} · Checking remote update`
          : zh
            ? '正在检查远端更新'
            : 'Checking remote update';
      case 'running': {
        const versionSpan = current && target && current !== target
          ? `${current} -> ${target}`
          : target || current;
        const pct =
          typeof bg.progress === 'number' && Number.isFinite(bg.progress)
            ? ` ${Math.round(clamp(bg.progress, 0, 100))}%`
            : '';
        if (versionSpan) {
          return zh
            ? `正在升级远端 ${versionSpan}${pct}`
            : `Upgrading remote ${versionSpan}${pct}`;
        }
        return zh ? `正在升级远端${pct}` : `Upgrading remote${pct}`;
      }
      case 'restarting': {
        const dest = target || current;
        return dest
          ? zh
            ? `正在重启远端服务 (${dest})`
            : `Restarting remote service (${dest})`
          : zh
            ? '正在重启远端服务'
            : 'Restarting remote service';
      }
      case 'succeeded': {
        const dest = target || current;
        return dest
          ? zh
            ? `已升级至 ${dest}`
            : `Upgraded to ${dest}`
          : zh
            ? '远端升级完成'
            : 'Remote upgrade complete';
      }
      case 'failed': {
        const detail = bg.error?.trim();
        if (detail) {
          return zh ? `远端升级失败：${detail}` : `Remote upgrade failed: ${detail}`;
        }
        return zh ? '远端升级失败' : 'Remote upgrade failed';
      }
    }
  }

  if (status.updateAvailable && target) {
    if (current && current !== target) {
      return zh
        ? `${current} · 可升级至 ${target}`
        : `${current} · Update available (${target})`;
    }
    return zh ? `可升级至 ${target}` : `Update available (${target})`;
  }

  return current;
}

export function draftFromDiscoveryEntry(entry: SshConfigDiscoveryEntry): SshHostDraft {
  return {
    label: entry.alias,
    host: entry.alias,
    user: entry.user ?? '',
    port: entry.port ?? DEFAULT_SSH_PORT,
    identityFile: entry.identityFile ?? '',
    proxyJump: entry.proxyJump ?? '',
    remotePort: DEFAULT_SSH_REMOTE_PORT,
    sshConfigAlias: entry.alias,
    autoUpgrade: true,
  };
}

export function normalizeSshPhase(value: unknown): SshConnectionPhase {
  if (typeof value === 'string' && VALID_PHASES.has(value as SshConnectionPhase)) {
    return value as SshConnectionPhase;
  }
  return 'disconnected';
}

export function normalizeSshBackgroundUpdate(
  value: unknown,
): SshBackgroundUpdateStatus | undefined {
  const row = record(value);
  if (typeof row.state !== 'string' || !VALID_UPDATE_STATES.has(row.state as SshBackgroundUpdateState)) {
    return undefined;
  }
  const from = optionalString(row.from);
  const to = optionalString(row.to);
  const method =
    typeof row.method === 'string' && VALID_UPDATE_METHODS.has(row.method as SshUpdateMethod)
      ? (row.method as SshUpdateMethod)
      : undefined;
  const progress =
    typeof row.progress === 'number' && Number.isFinite(row.progress)
      ? clamp(row.progress, 0, 100)
      : undefined;
  const error = optionalString(row.error);

  return shake({
    state: row.state as SshBackgroundUpdateState,
    from: from || undefined,
    to: to || undefined,
    method: method || undefined,
    progress,
    error: error || undefined,
  });
}

export function normalizeSshHostConfig(value: unknown): SshHostConfig | null {
  const row = record(value);
  const id = optionalString(row.id);
  const hostValue = optionalString(row.host);
  if (!id || !hostValue) return null;
  const label = optionalString(row.label) ?? hostValue;
  const user = optionalString(row.user);
  const port = optionalPort(row.port);
  const identityFile = optionalString(row.identityFile);
  const proxyJump = optionalString(row.proxyJump);
  const remotePort = optionalPort(row.remotePort);
  const sshConfigAlias = optionalString(row.sshConfigAlias);
  const autoUpgrade = typeof row.autoUpgrade === 'boolean' ? row.autoUpgrade : true;
  const now = Date.now();
  return shake({
    id,
    label,
    host: hostValue,
    user: user || undefined,
    port,
    identityFile: identityFile || undefined,
    proxyJump: proxyJump || undefined,
    remotePort,
    sshConfigAlias: sshConfigAlias || undefined,
    autoUpgrade,
    createdAt: optionalTimestamp(row.createdAt, now),
    updatedAt: optionalTimestamp(row.updatedAt, now),
  });
}

export function normalizeSshHostStatus(value: unknown): SshHostStatus | null {
  const row = record(value);
  const id = optionalString(row.id);
  if (!id) return null;
  const phase = normalizeSshPhase(row.phase);
  const localPort = optionalPort(row.localPort);
  const localUrl =
    optionalString(row.localUrl) ?? (localPort !== undefined ? `http://127.0.0.1:${localPort}` : undefined);
  const connectionId = optionalString(row.connectionId);
  const error = optionalString(row.error);
  const remoteVersion = optionalString(row.remoteVersion);
  const targetVersion = optionalString(row.targetVersion);
  const updateAvailable = typeof row.updateAvailable === 'boolean' ? row.updateAvailable : undefined;
  const backgroundUpdate = normalizeSshBackgroundUpdate(row.backgroundUpdate);
  return shake({
    id,
    phase,
    localPort,
    localUrl: localUrl || undefined,
    connectionId: connectionId || undefined,
    error: error || undefined,
    remoteVersion: remoteVersion || undefined,
    targetVersion: targetVersion || undefined,
    updateAvailable,
    backgroundUpdate: backgroundUpdate || undefined,
    updatedAt: optionalTimestamp(row.updatedAt, Date.now()),
  });
}

export function normalizeSshDiscoveryEntry(value: unknown): SshConfigDiscoveryEntry | null {
  const row = record(value);
  const alias = optionalString(row.alias);
  if (!alias || alias.startsWith('-') || WHITESPACE_RE.test(alias) || CONTROL_CHARS_RE.test(alias)) {
    return null;
  }
  const hostName = optionalString(row.hostName);
  const user = optionalString(row.user);
  const port = optionalPort(row.port);
  const identityFile = optionalString(row.identityFile);
  const proxyJump = optionalString(row.proxyJump);
  return shake({
    alias,
    hostName: hostName || undefined,
    user: user || undefined,
    port,
    identityFile: identityFile || undefined,
    proxyJump: proxyJump || undefined,
  });
}

function normalizeHostList(value: unknown): SshHostConfig[] {
  if (!Array.isArray(value)) return [];
  const result: SshHostConfig[] = [];
  for (const item of value) {
    const normalized = normalizeSshHostConfig(item);
    if (normalized) result.push(normalized);
  }
  return result;
}

function normalizeStatusMap(value: unknown): Record<string, SshHostStatus> {
  const raw = record(value);
  const result: Record<string, SshHostStatus> = {};
  for (const [key, item] of Object.entries(raw)) {
    const normalized = normalizeSshHostStatus(item);
    if (normalized) {
      result[normalized.id] = normalized;
    } else if (key.trim()) {
      const withId = normalizeSshHostStatus({ ...record(item), id: key });
      if (withId) result[withId.id] = withId;
    }
  }
  return result;
}

function assertValidHostId(id: string): string {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!trimmed || WHITESPACE_RE.test(trimmed) || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('ssh_host_id_required');
  }
  return trimmed;
}

export async function listSshHosts(): Promise<{
  hosts: SshHostConfig[];
  statuses: Record<string, SshHostStatus>;
}> {
  const response = record(await native('desktop.ssh.list', {}));
  if (!Array.isArray(response.hosts)) throw new Error('invalid_ssh_host_list');
  return {
    hosts: normalizeHostList(response.hosts),
    statuses: normalizeStatusMap(response.statuses),
  };
}

export async function discoverSshConfig(): Promise<SshConfigDiscoveryEntry[]> {
  const response = record(await native('desktop.ssh.discoverConfig', {}));
  if (!Array.isArray(response.entries)) return [];
  const result: SshConfigDiscoveryEntry[] = [];
  for (const item of response.entries) {
    const normalized = normalizeSshDiscoveryEntry(item);
    if (normalized) result.push(normalized);
  }
  return result;
}

export async function saveSshHost(
  input: SshHostDraft,
): Promise<{ host: SshHostConfig; hosts: SshHostConfig[] }> {
  const validation = validateSshHostInput(input);
  if (!validation.ok) {
    throw new Error(validation.code);
  }
  const response = record(await native('desktop.ssh.save', { host: validation.value }));
  const saved = normalizeSshHostConfig(response.host);
  const hosts = normalizeHostList(response.hosts);
  if (!saved) {
    const fallback = hosts.find(item => item.id === validation.value.id || item.host === validation.value.host);
    if (!fallback) throw new Error('invalid_ssh_host_response');
    return { host: fallback, hosts };
  }
  return { host: saved, hosts };
}

export async function removeSshHost(
  id: string,
): Promise<{ hosts: SshHostConfig[]; snapshot?: unknown }> {
  const hostId = assertValidHostId(id);
  const response = record(await native('desktop.ssh.remove', { id: hostId }));
  return {
    hosts: normalizeHostList(response.hosts),
    ...(response.snapshot !== undefined ? { snapshot: response.snapshot } : {}),
  };
}

export async function connectSshHost(
  id: string,
  options: SshConnectOptions = {},
): Promise<SshConnectResult> {
  const hostId = assertValidHostId(id);
  const payload: Record<string, unknown> = { id: hostId };
  if (typeof options.password === 'string' && options.password.length > 0) {
    payload.password = options.password;
  }
  if (typeof options.select === 'boolean') {
    payload.select = options.select;
  }
  if (typeof options.reuseIfConnected === 'boolean') {
    payload.reuseIfConnected = options.reuseIfConnected;
  }
  const timeout =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 60_000;
  const response = record(await native('desktop.ssh.connect', payload, { timeout }));
  const status =
    normalizeSshHostStatus(response.status) ?? {
      id: hostId,
      phase: 'disconnected',
      updatedAt: Date.now(),
    };
  const connectionRow = record(response.connection);
  const connectionId =
    status.connectionId ??
    optionalString(connectionRow.id) ??
    (status.phase === 'connected' ? `ssh:${hostId}` : undefined);

  return shake({
    status: connectionId && !status.connectionId ? { ...status, connectionId } : status,
    connectionId: connectionId || undefined,
    ...(response.connection !== undefined ? { connection: response.connection } : {}),
    ...(response.runtimeScope !== undefined ? { runtimeScope: response.runtimeScope } : {}),
    ...(response.snapshot !== undefined ? { snapshot: response.snapshot } : {}),
  });
}

export async function disconnectSshHost(
  id: string,
): Promise<{ status: SshHostStatus; snapshot?: unknown }> {
  const hostId = assertValidHostId(id);
  const response = record(await native('desktop.ssh.disconnect', { id: hostId }));
  const status =
    normalizeSshHostStatus(response.status) ?? {
      id: hostId,
      phase: 'disconnected',
      updatedAt: Date.now(),
    };
  return {
    status,
    ...(response.snapshot !== undefined ? { snapshot: response.snapshot } : {}),
  };
}

export async function getSshStatuses(
  id?: string,
): Promise<Record<string, SshHostStatus>> {
  const payload = id !== undefined ? { id: assertValidHostId(id) } : {};
  const response = record(await native('desktop.ssh.status', payload));
  return normalizeStatusMap(response.statuses);
}

export async function getSshLogs(id: string): Promise<string[]> {
  const hostId = assertValidHostId(id);
  const response = record(await native('desktop.ssh.logs', { id: hostId }));
  if (!Array.isArray(response.lines)) return [];
  return response.lines.filter((line): line is string => typeof line === 'string');
}

export async function checkSshHostUpdate(
  id: string,
  channel?: SshUpdateChannel,
): Promise<SshCheckUpdateResult> {
  const hostId = assertValidHostId(id);
  const payload: Record<string, unknown> = { id: hostId };
  if (channel === 'stable' || channel === 'beta') {
    payload.channel = channel;
  }
  const response = record(await native('desktop.ssh.checkUpdate', payload, { timeout: 30_000 }));
  const status = normalizeSshHostStatus(response.status) ?? undefined;
  const remoteVersion = optionalString(response.remoteVersion) ?? status?.remoteVersion;
  const targetVersion = optionalString(response.targetVersion) ?? status?.targetVersion;
  const updateAvailable =
    typeof response.updateAvailable === 'boolean'
      ? response.updateAvailable
      : Boolean(status?.updateAvailable);
  const rawMethod = response.method;
  const method: SshUpdateMethod | 'none' | undefined =
    rawMethod === 'none'
      ? 'none'
      : typeof rawMethod === 'string' && VALID_UPDATE_METHODS.has(rawMethod as SshUpdateMethod)
        ? (rawMethod as SshUpdateMethod)
        : undefined;
  const supported = typeof response.supported === 'boolean' ? response.supported : true;
  const reason = optionalString(response.reason);

  return shake({
    status: status || undefined,
    remoteVersion: remoteVersion || undefined,
    targetVersion: targetVersion || undefined,
    updateAvailable,
    method: method || undefined,
    supported,
    reason: reason || undefined,
  });
}

export async function upgradeSshHost(
  id: string,
  options: SshUpgradeOptions = {},
): Promise<{ status: SshHostStatus }> {
  const hostId = assertValidHostId(id);
  const payload: Record<string, unknown> = { id: hostId };
  if (typeof options.targetVersion === 'string' && options.targetVersion.trim()) {
    const trimmed = options.targetVersion.trim();
    if (CONTROL_CHARS_RE.test(trimmed) || WHITESPACE_RE.test(trimmed) || trimmed.startsWith('-')) {
      throw new Error('invalid_target_version');
    }
    payload.targetVersion = trimmed;
  }
  if (options.channel === 'stable' || options.channel === 'beta') {
    payload.channel = options.channel;
  }
  const response = record(await native('desktop.ssh.upgrade', payload, { timeout: 30_000 }));
  const status =
    normalizeSshHostStatus(response.status) ?? {
      id: hostId,
      phase: 'connected',
      updatedAt: Date.now(),
    };
  return { status };
}

export async function retrySshHostUpdate(id: string): Promise<{ status: SshHostStatus }> {
  const hostId = assertValidHostId(id);
  const response = record(await native('desktop.ssh.retryUpdate', { id: hostId }, { timeout: 30_000 }));
  const status =
    normalizeSshHostStatus(response.status) ?? {
      id: hostId,
      phase: 'connected',
      updatedAt: Date.now(),
    };
  return { status };
}

export function subscribeSshStatus(listener: (status: SshHostStatus) => void): () => void {
  if (!host || typeof host.on !== 'function') {
    return () => {};
  }
  return host.on('desktop.ssh.status', raw => {
    const payload = record(raw);
    const candidate = payload.status !== undefined ? payload.status : payload;
    const normalized = normalizeSshHostStatus(candidate);
    if (normalized) listener(normalized);
  });
}
