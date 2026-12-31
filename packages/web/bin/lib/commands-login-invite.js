import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { discoverLifecycleInstances, getLatestInstance } from './cli-lifecycle.js';
import { requestJson } from './cli-http.js';
import {
  intro as clackIntro,
  outro as clackOutro,
  log as clackLog,
  isJsonMode,
  isQuietMode,
  printJson,
  logStatus,
} from '../cli-output.js';

const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/;
const CREATE_LOGIN_TICKET_ENDPOINT = '/api/yuri/swarm/account/createLoginTicket';

function formatLoginInviteUrl({ issuerId, ticket }) {
  if (typeof issuerId !== 'string' || !LOWER_HEX_64_RE.test(issuerId)) {
    throw new TunnelCliError('Gateway returned an invalid login invite issuerId.', EXIT_CODE.GENERAL_ERROR);
  }
  if (typeof ticket !== 'string' || !LOWER_HEX_64_RE.test(ticket)) {
    throw new TunnelCliError('Gateway returned an invalid login invite ticket.', EXIT_CODE.GENERAL_ERROR);
  }
  return `yuri://login?issuer=${issuerId}&ticket=${ticket}`;
}

async function renderLoginInviteQrCode(url) {
  try {
    const qrcode = await import('qrcode-terminal');
    await new Promise((resolve) => {
      qrcode.default.generate(url, { small: true }, (rendered) => {
        process.stdout.write(`\nScan this QR code with another Yuri device:\n\n${rendered}\n`);
        resolve();
      });
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logStatus('warning', `Could not render QR code: ${detail}`);
  }
}

async function resolveTargetInstance(options) {
  const instances = await discoverLifecycleInstances(options);
  if (options.explicitPort) {
    const target = instances[0] || null;
    if (!target) {
      throw new TunnelCliError(
        `No running Yuri instance found on port ${options.port}.`,
        EXIT_CODE.NETWORK_RUNTIME_ERROR,
      );
    }
    return target;
  }

  const latest = getLatestInstance(instances);
  if (!latest) {
    throw new TunnelCliError(
      'No running Yuri instance found. Start Yuri with `yuri serve` or specify `--port <port>`.',
      EXIT_CODE.NETWORK_RUNTIME_ERROR,
    );
  }
  return latest;
}

function createLoginInviteCommand({ renderQrCode = renderLoginInviteQrCode } = {}) {
  return async function loginInviteCommand(options = {}) {
    const target = await resolveTargetInstance(options);
    if (target.runtime === 'desktop') {
      throw new TunnelCliError(
        `Port ${target.port} is managed by Yuri Desktop. Create a login invite from the Desktop app instead.`,
        EXIT_CODE.AUTH_CONFIG_ERROR,
      );
    }
    const requestHost = typeof options.host === 'string' && options.host.trim().length > 0
      ? options.host.trim()
      : (typeof target.host === 'string' && target.host.trim().length > 0 ? target.host.trim() : undefined);

    let response;
    let body;
    try {
      ({ response, body } = await requestJson(target.port, CREATE_LOGIN_TICKET_ENDPOINT, {
        method: 'POST',
        body: '{}',
        uiPassword: options.uiPassword,
        host: requestHost,
      }));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new TunnelCliError(
        `Could not reach local Yuri instance on port ${target.port}: ${detail}`,
        EXIT_CODE.NETWORK_RUNTIME_ERROR,
      );
    }

    if (!response.ok) {
      const serverError = typeof body?.error === 'string' && body.error.trim().length > 0
        ? body.error.trim()
        : '';
      if (response.status === 401) {
        throw new TunnelCliError(
          serverError
            ? `${serverError}. Provide --ui-password or set YURI_UI_PASSWORD for local owner authentication.`
            : 'Local owner authentication required. Provide --ui-password or set YURI_UI_PASSWORD.',
          EXIT_CODE.AUTH_CONFIG_ERROR,
        );
      }
      if (response.status === 403) {
        throw new TunnelCliError(
          serverError || 'Local owner access required to create a login invite.',
          EXIT_CODE.AUTH_CONFIG_ERROR,
        );
      }
      throw new TunnelCliError(
        serverError || `Failed to create login invite (HTTP ${response.status}).`,
        EXIT_CODE.GENERAL_ERROR,
      );
    }

    const expiresAt = body?.expiresAt;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) {
      throw new TunnelCliError('Gateway returned an invalid login invite expiration.', EXIT_CODE.GENERAL_ERROR);
    }
    const loginUrl = formatLoginInviteUrl({
      issuerId: body?.issuerId,
      ticket: body?.ticket,
    });

    if (isJsonMode(options)) {
      printJson({
        port: target.port,
        loginUrl,
        expiresAt,
      });
      return;
    }

    if (isQuietMode(options)) {
      process.stdout.write(`${loginUrl}\n`);
      return;
    }

    clackIntro('Yuri Login Invite');
    if (!options.explicitPort) {
      logStatus('info', `using local instance on port ${target.port}`);
    }
    logStatus('success', loginUrl);
    clackLog.info(`Expires at: ${new Date(expiresAt).toISOString()}`);
    clackLog.info('Scan or open this link on another Yuri device to submit a sign-in approval request. It is single-use and short-lived.');
    if (options.qr === true) {
      await renderQrCode(loginUrl);
    }
    clackOutro('login invite created');
  };
}

export { createLoginInviteCommand };
