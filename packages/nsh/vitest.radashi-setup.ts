import vm from "node:vm";
import * as radashi from "radashi";

const wrapSandbox = <T extends Record<string, unknown> | undefined>(sandbox: T): T => {
  if (!sandbox || typeof sandbox !== "object" || typeof sandbox.require !== "function") {
    return sandbox;
  }
  const originalRequire = sandbox.require as (id: string) => unknown;
  return {
    ...sandbox,
    require: (id: string) => (id === "radashi" ? radashi : originalRequire(id)),
  } as T;
};

const origRunInNewContext = vm.runInNewContext;
vm.runInNewContext = function runInNewContextWithRadashi(
  code: string,
  contextObject?: vm.Context,
  options?: vm.RunningCodeInNewContextOptions | string,
) {
  return origRunInNewContext.call(vm, code, wrapSandbox(contextObject), options);
} as typeof vm.runInNewContext;

const origScriptRunInNewContext = vm.Script.prototype.runInNewContext;
vm.Script.prototype.runInNewContext = function scriptRunInNewContextWithRadashi(
  contextObject?: vm.Context,
  options?: vm.RunningCodeInNewContextOptions,
) {
  return origScriptRunInNewContext.call(this, wrapSandbox(contextObject), options);
};
