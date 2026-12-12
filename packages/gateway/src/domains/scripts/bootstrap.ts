import type { JsonObject, ScriptCaller, ScriptRunEvent, ScriptTrigger } from './contract.ts';
import { scriptPluginPath } from '../../plugins/tool-name.ts';

/** File names given to QuickJS; stack frames are matched against `SCRIPT_FILE` to recover user lines. */
export const SCRIPT_FILE = 'script.js';
export const BOOTSTRAP_FILE = 'bootstrap.js';

/** Internal host-call names handled by the engine itself (never forwarded to user handlers). */
export const INTERNAL_LOG = '__log';
export const INTERNAL_SKIP = '__skip';

export interface RunGlobals {
  readonly id: string;
  readonly trigger: ScriptTrigger;
  readonly caller: ScriptCaller;
  readonly scheduledAt: number;
  readonly lastRun: { readonly at: number; readonly status: string } | null;
  readonly state: JsonObject;
  readonly event?: ScriptRunEvent | null;
  readonly assistantId?: string | null;
}

export interface BootstrapInput {
  /** Dotted handler names without the `yuri.` prefix. */
  readonly handlerNames: ReadonlyArray<string>;
  readonly run: RunGlobals;
}

const NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

export function isValidHandlerName(name: string): boolean {
  return NAME_PATTERN.test(name) && !name.split('.').some((part) => FORBIDDEN_SEGMENTS.has(part));
}

const GUEST_SOURCE = String.raw`
(function (init) {
  'use strict';
  var call = globalThis.__yuriCall;
  delete globalThis.__yuriCall;
  var stringify = JSON.stringify.bind(JSON);
  var parse = JSON.parse.bind(JSON);
  var NativePromise = Promise;
  var defineProperty = Object.defineProperty;
  var SCRIPT_FILE = init.scriptFile;

  function callerLine() {
    var stack = new Error().stack;
    if (typeof stack !== 'string') return 0;
    var marker = stack.indexOf(SCRIPT_FILE + ':');
    if (marker < 0) return 0;
    var n = parseInt(stack.slice(marker + SCRIPT_FILE.length + 1), 10);
    return n > 0 ? n : 0;
  }

  class YuriError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'YuriError';
      this.code = code;
    }
  }

  function makeError(code, message, line) {
    var error = new YuriError(code, message);
    if (line > 0) error.stack = 'YuriError: ' + message + '\n    at yuri (' + SCRIPT_FILE + ':' + line + ':1)\n';
    return error;
  }

  function parseFailure(reason) {
    try {
      var info = parse(String(reason));
      return { code: String(info.code), message: String(info.message) };
    } catch (e) {
      return { code: 'internal_error', message: String(reason) };
    }
  }

  function invoke(name, args) {
    var line = callerLine();
    var payload;
    try {
      payload = stringify(args);
    } catch (e) {
      return NativePromise.reject(makeError('validation_error', 'arguments must be JSON serializable', line));
    }
    return call(name, payload, line).then(
      function (text) { return parse(text); },
      function (reason) {
        var info = parseFailure(reason);
        throw makeError(info.code, info.message, line);
      }
    );
  }

  var yuri = {};
  var plugins = Object.create(null);
  function method(name) {
    return function () { return invoke(name, Array.prototype.slice.call(arguments)); };
  }
  function member(name) {
    return /^[A-Za-z_$][\w$]*$/.test(name) ? '.' + name : '[' + stringify(name) + ']';
  }
  function accessibleKey(key) {
    return typeof key === 'string' && key !== '__proto__' && key !== 'prototype' && key !== 'constructor';
  }
  function pluginTools(id, tools) {
    return new Proxy(tools, { get: function (target, key) {
      if (!accessibleKey(key)) return undefined;
      if (Object.prototype.hasOwnProperty.call(target, key)) return target[key];
      return key === 'then' ? undefined : method('plugins' + member(id) + member(key));
    } });
  }
  init.plugins.forEach(function (entry) {
    var id = entry[0], tool = entry[1], name = entry[2];
    if (!plugins[id]) plugins[id] = Object.create(null);
    plugins[id][tool] = method(name);
  });
  Object.keys(plugins).forEach(function (id) { plugins[id] = pluginTools(id, Object.freeze(plugins[id])); });
  yuri.plugins = new Proxy(Object.freeze(plugins), { get: function (target, key) {
    if (!accessibleKey(key)) return undefined;
    if (Object.prototype.hasOwnProperty.call(target, key)) return target[key];
    return key === 'then' ? undefined : pluginTools(key, Object.create(null));
  } });
  init.names.forEach(function (name) {
    var parts = name.split('.');
    var target = yuri;
    for (var i = 0; i < parts.length - 1; i++) {
      var key = parts[i];
      if (!Object.prototype.hasOwnProperty.call(target, key)) target[key] = {};
      target = target[key];
    }
    target[parts[parts.length - 1]] = method(name);
  });

  function requireText(value, label) {
    if (typeof value !== 'string' || value === '') throw makeError('validation_error', label + ' must be a non-empty string', callerLine());
    return value;
  }
  function link(path, params) {
    var query = [];
    params.forEach(function (pair) {
      var value = pair[1];
      if (value === undefined || value === null || value === '') return;
      query.push(pair[0] + '=' + encodeURIComponent(String(value)));
    });
    return 'yuri://' + path + (query.length ? '?' + query.join('&') : '');
  }
  function options(value) {
    return value && typeof value === 'object' ? value : {};
  }
  function directoryOf(value) {
    return typeof value === 'string' ? value : options(value).directory;
  }
  yuri.links = {
    session: function (sessionID, opts) {
      return link('session/' + encodeURIComponent(requireText(sessionID, 'sessionID')), [['directory', options(opts).directory]]);
    },
    newSession: function (opts) {
      var o = options(opts);
      return link('new-session', [['directory', o.directory], ['prompt', o.prompt], ['project', o.project], ['agent', o.agent], ['model', o.model]]);
    },
    project: function (directory) {
      return link('open-project', [['directory', requireText(directoryOf(directory), 'directory')]]);
    },
    host: function (hostId) {
      return 'yuri://host/' + encodeURIComponent(requireText(hostId, 'hostId'));
    },
    settings: function (section) {
      return 'yuri://settings/' + encodeURIComponent(requireText(section, 'section'));
    }
  };

  function format(value) {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack ? String(value.stack) : value.name + ': ' + value.message;
    try {
      var text = stringify(value);
      return text === undefined ? String(value) : text;
    } catch (e) {
      return String(value);
    }
  }
  function emit(level, args) {
    call(init.logName, stringify([level, Array.prototype.map.call(args, format).join(' ')]), 0);
  }
  var consoleObject = {};
  ['log', 'info', 'warn', 'error'].forEach(function (level) {
    consoleObject[level] = function () { emit(level, arguments); };
  });

  function SkipSignal() {}
  var run = {};
  var info = init.run;
  ['id', 'trigger', 'caller', 'scheduledAt', 'lastRun'].forEach(function (key) {
    defineProperty(run, key, { value: info[key], enumerable: true });
  });
  defineProperty(run, 'event', { value: info.event === undefined ? null : info.event, enumerable: true });
  defineProperty(run, 'assistantId', { value: info.assistantId === undefined ? null : info.assistantId, enumerable: true });
  run.state = info.state;
  defineProperty(run, 'skip', {
    value: function (reason) {
      call(init.skipName, stringify([reason === undefined ? '' : String(reason)]), callerLine());
      throw new SkipSignal();
    }
  });

  defineProperty(globalThis, 'yuri', { value: yuri, enumerable: true });
  defineProperty(globalThis, 'run', { value: run, enumerable: true });
  defineProperty(globalThis, 'YuriError', { value: YuriError });
  defineProperty(globalThis, 'console', { value: consoleObject, writable: true, configurable: true });
})
`;

/** Builds the guest prelude source; `init` is bound inline, so evaluating the source installs the globals. */
export function buildBootstrapSource(input: BootstrapInput): string {
  const names: string[] = [];
  const plugins: Array<[string, string, string]> = [];
  for (const name of input.handlerNames) {
    if (name === 'plugins' || /^plugins[.\[]/.test(name)) {
      const path = scriptPluginPath(name);
      if (!path) throw new Error(`Invalid script handler name: ${name}`);
      plugins.push([...path, name]);
      continue;
    }
    if (!isValidHandlerName(name)) throw new Error(`Invalid script handler name: ${name}`);
    names.push(name);
  }
  const init = {
    scriptFile: SCRIPT_FILE,
    logName: INTERNAL_LOG,
    skipName: INTERNAL_SKIP,
    names,
    plugins,
    run: input.run,
  };
  return `${GUEST_SOURCE.trim()}(JSON.parse(${JSON.stringify(JSON.stringify(init))}));`;
}

/** Wraps user source so prefix and source share line 1 (guest line numbers equal source lines). */
export function wrapUserSource(source: string): string {
  return `(async () => {${source}\n})()`;
}
