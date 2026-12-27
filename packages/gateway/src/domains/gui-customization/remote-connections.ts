import { guard } from 'radashi';
import { RouteTier, type GatewayRouter, type RouteContext } from '../../core/router.ts';
import { readBytes, route } from '../assistants/support.ts';
import {
  authorizeSkillRequest,
  isBoundSkillCaller,
  parseSkillCaller,
  type SkillAuthOptions,
  type SkillSessionClient,
} from './skill-caller.ts';

export const REMOTE_CONNECTIONS_SKILL_PATH = '/api/yuri/session-skills/remote-connections';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;
const MAX_BODY_BYTES = 16 * 1024;

const noStoreJson = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE_HEADERS });

export interface RemoteConnectionsAdapter {
  readonly list: (input?: Record<string, unknown>) => Promise<unknown>;
  readonly setup: (input: { readonly id?: string; readonly sshCommand?: string; readonly nickname?: string }) => Promise<unknown>;
  readonly pair: (input: { readonly id?: string; readonly relayUrl?: string; readonly label?: string }) => Promise<unknown>;
}

export interface RegisterRemoteConnectionsSkillOptions extends SkillAuthOptions {
  readonly adapter?: RemoteConnectionsAdapter | null;
  readonly createClient: () => SkillSessionClient;
  readonly hostOrigin?: string | ((req: Request) => string | null | undefined);
  readonly hasAssistant?: (assistantID: string) => boolean | Promise<boolean>;
}

function validInput(operation: string, input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  const allowed =
    operation === 'setup'
      ? ['id', 'sshCommand', 'nickname']
      : operation === 'pair'
        ? ['id', 'relayUrl', 'label']
        : [];
  if (Object.keys(record).some((key) => !allowed.includes(key))) return false;
  if (
    Object.values(record).some(
      (value) => typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\x00-\x1f]/.test(value),
    )
  ) {
    return false;
  }
  if (operation === 'setup' && (Boolean(record.id) === Boolean(record.sshCommand) || (record.id && record.nickname))) {
    return false;
  }
  if (typeof record.relayUrl === 'string' && record.relayUrl) {
    const relayUrlOk = guard(() => {
      const url = new URL(record.relayUrl as string);
      return ['ws:', 'wss:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
    });
    if (relayUrlOk !== true) return false;
  }
  return true;
}

const KNOWN_ERROR_STATUS: Record<string, number> = {
  invalid_input: 400,
  instance_not_found: 404,
  external_instance: 409,
  instance_not_ready: 409,
  unsupported: 501,
};

/** Loopback + service/skill credential + admitted-caller binding, never browser/native IPC. */
export function registerRemoteConnectionsSkill(
  router: GatewayRouter,
  options: RegisterRemoteConnectionsSkillOptions,
): GatewayRouter {
  const { adapter = null, createClient, hostOrigin, hasAssistant } = options;

  router.post(
    REMOTE_CONNECTIONS_SKILL_PATH,
    route(async (ctx: RouteContext) => {
      if (!(await authorizeSkillRequest(ctx, options))) {
        return noStoreJson({ error: 'Forbidden' }, 403);
      }
      if (!adapter) {
        return noStoreJson({ code: 'remote_connections_unsupported', error: 'Requires the local desktop Host' }, 501);
      }

      let rawBytes: Uint8Array;
      try {
        rawBytes = await readBytes(ctx.request, MAX_BODY_BYTES);
      } catch {
        return noStoreJson({ code: 'payload_too_large', error: 'Request payload too large' }, 413);
      }

      let body: Record<string, unknown>;
      try {
        const text = Buffer.from(rawBytes).toString('utf8');
        const parsed: unknown = text.trim() ? JSON.parse(text) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return noStoreJson({ code: 'invalid_input', error: 'Invalid connection input' }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return noStoreJson({ code: 'invalid_input', error: 'Invalid connection input' }, 400);
      }

      const operation = typeof body.operation === 'string' ? body.operation : '';
      const input = (body.input === undefined ? {} : body.input) as Record<string, unknown>;
      const caller = parseSkillCaller(body);

      if (!caller || !['describe', 'list', 'setup', 'pair'].includes(operation) || !validInput(operation, input)) {
        return noStoreJson({ code: 'invalid_input', error: 'Invalid connection input' }, 400);
      }

      try {
        if (!(await isBoundSkillCaller(ctx.request, caller, { createClient, hasAssistant, hostOrigin, privateBinding: options.privateBinding }))) {
          return noStoreJson({ error: 'Caller is not bound to this Host' }, 403);
        }
        if (operation === 'describe') {
          return noStoreJson({
            supported: true,
            inputs: {
              setup: '{sshCommand, nickname?} or {id}',
              pair: '{id?, relayUrl?, label?}; omitted id means this local desktop',
              list: '{}',
            },
            installation:
              'New Linux SSH connections use the matching self-contained release (x64/arm64, glibc 2.36+), without system Node/npm/Python/compiler. Existing saved installation choices and macOS keep their package-manager path.',
            completion:
              'setup starts asynchronous SSH installation and config sync. Poll list until running=false; phase=ready alone does not confirm sync or Magpie gateway. Warnings mean partial completion.',
          });
        }
        if (operation === 'list') return noStoreJson(await adapter.list(input));
        if (operation === 'setup') return noStoreJson(await adapter.setup(input));
        return noStoreJson(await adapter.pair(input));
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        const code = (error as { code?: string } | null)?.code ?? message;
        const status = KNOWN_ERROR_STATUS[code];
        if (Number.isInteger(status)) {
          return noStoreJson({ code, error: 'Check the connection input or saved instance status' }, status);
        }
        return noStoreJson(
          {
            code: 'remote_connection_failed',
            error: 'Connection operation unavailable; check saved instance status before retrying',
          },
          503,
        );
      }
    }),
    RouteTier.YURI_DOMAINS,
  );

  return router;
}
