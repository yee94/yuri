export function requiresStartupSetupTour(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  if (settings.desktopInitialHostChoiceCompleted === true || settings.desktopDefaultHostId) return false;
  if (settings.desktopWindowState || settings.desktopWindowStates?.length || settings.desktopHosts?.length) return false;
  return settings.projects === undefined || (Array.isArray(settings.projects) && settings.projects.length === 0);
}

export function createSetupTourWindowHost({ BrowserWindow, shell, authorize, fromOwner }) {
  const byOwner = new Map();
  const byGuide = new Map();

  const close = (owner) => {
    const guide = byOwner.get(owner.id)?.guide;
    if (guide && !guide.isDestroyed()) guide.close();
  };

  const focus = (record) => {
    if (!record?.ready || record.guide.isDestroyed()) return;
    if (record.guide.isMinimized()) record.guide.restore();
    record.guide.show();
    record.guide.focus();
  };

  const open = (owner, input, completeStartup) => {
    const ownerId = owner?.id ?? null;
    const existing = byOwner.get(ownerId);
    if (existing) {
      focus(existing);
      return existing.result;
    }

    const { url, title, backgroundColor, preload, runtime, bootOutcome, additionalArguments } = fromOwner(owner);
    const directory = typeof input?.directory === 'string' && input.directory.length <= 4096 ? input.directory : null;
    const runtimeKey = typeof input?.runtimeKey === 'string' && input.runtimeKey.length <= 2048 ? input.runtimeKey : '';
    if (!runtimeKey) throw new Error('Setup tour requires a workspace runtime');
    const guide = new BrowserWindow({
      title,
      width: 740,
      height: 720,
      minWidth: 580,
      minHeight: 560,
      show: false,
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 18, y: 16 },
      fullscreenable: false,
      backgroundColor,
      webPreferences: { preload, additionalArguments, contextIsolation: true, nodeIntegration: false, sandbox: false },
    });
    guide.__yuriSetupTour = true;
    guide.__yuriRuntimeConfig = runtime;
    guide.__yuriBootOutcome = bootOutcome;

    const record = { guide, directory, runtimeKey, completeStartup, completing: false, ready: false, failure: null, handoff: null, result: null };
    byOwner.set(ownerId, record);
    byGuide.set(guide.id, record);
    const retire = () => close(owner);
    owner?.once('closed', retire);
    owner?.webContents.on('did-start-navigation', onOwnerNavigation);
    function onOwnerNavigation({ isInPlace, isMainFrame }) {
      if (isMainFrame && !isInPlace) retire();
    }

    guide.on('close', (event) => {
      if (record.completing) event.preventDefault();
    });
    guide.webContents.on('will-navigate', (event) => event.preventDefault());
    guide.webContents.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:\/\//i.test(target)) void shell.openExternal(target).catch(() => {});
      return { action: 'deny' };
    });
    record.result = new Promise((resolve, reject) => {
      const startupDeadline = setTimeout(() => {
        if (record.ready || guide.isDestroyed()) return;
        reject(new Error('Setup tour renderer did not become ready'));
        guide.destroy();
      }, 20_000);
      guide.once('closed', () => {
        clearTimeout(startupDeadline);
        byOwner.delete(ownerId);
        byGuide.delete(guide.id);
        if (owner && !owner.isDestroyed()) {
          owner.removeListener('closed', retire);
          owner.webContents.removeListener('did-start-navigation', onOwnerNavigation);
          if (record.handoff) {
            if (owner.isMinimized()) owner.restore();
            owner.show();
            owner.focus();
          }
        }
        if (record.failure) reject(record.failure);
        else resolve(record.handoff);
      });
      guide.webContents.once('render-process-gone', () => {
        reject(new Error('Setup tour renderer exited'));
        if (!guide.isDestroyed()) guide.destroy();
      });
      void guide.loadURL(url).catch((error) => {
        reject(error);
        if (!guide.isDestroyed()) guide.destroy();
      });
    });
    return record.result;
  };

  return {
    close,
    openStartup: (complete) => open(null, { runtimeKey: 'local' }, complete),
    focusStartup: () => focus(byOwner.get(null)),
    dispatch(event, action, input) {
      if (!authorize(event)) throw new Error('Setup tour requires the desktop application frame');
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window) throw new Error('Setup tour window is unavailable');
      if (action === 'open' && window.__yuriLabel?.startsWith('main') && !window.__yuriMiniChat) {
        return open(window, input);
      }
      const record = byGuide.get(window.id);
      if (!record) throw new Error('Setup tour action requires the guide window');
      if (action === 'context') return {
        directory: record.directory,
        runtimeKey: record.runtimeKey,
        ...(record.completeStartup ? { firstRun: true } : {}),
      };
      if (action === 'ready') {
        if (!record.ready) {
          record.ready = true;
          window.show();
        }
        return null;
      }
      if (action === 'finish') {
        if (input?.kind === 'unavailable') record.failure = new Error('Setup tour lost its workspace runtime');
        let handoff = null;
        if (input?.kind === 'chat') {
          handoff = {
            kind: 'chat',
            initialPrompt: typeof input.initialPrompt === 'string' ? input.initialPrompt.slice(0, 4096) : undefined,
            importHistory: input.importHistory === true,
          };
        } else if (record.completeStartup && input?.kind === 'remote') {
          handoff = {
            kind: 'remote',
            url: typeof input.url === 'string' ? input.url.slice(0, 2048) : '',
            label: typeof input.label === 'string' ? input.label.slice(0, 256) : '',
            redeemUrl: typeof input.redeemUrl === 'string' ? input.redeemUrl.slice(0, 8192) : undefined,
          };
        }
        if (record.completeStartup && !record.failure) {
          if (!handoff || !record.ready) throw new Error('Complete startup in the setup tour');
          if (record.completing) return null;
          record.completing = true;
          return Promise.resolve().then(() => record.completeStartup(handoff)).then((completed) => {
            record.handoff = completed ?? handoff;
            record.completing = false;
            if (!window.isDestroyed()) window.close();
          }).finally(() => { record.completing = false; });
        }
        record.handoff = handoff;
        window.close();
        return null;
      }
      throw new Error('Unknown setup tour action');
    },
  };
}
