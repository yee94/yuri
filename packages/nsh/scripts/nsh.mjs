import { spawnSync } from 'node:child_process';
import { resolveNshBinSync } from './nsh-toolchain.mjs';

const result = spawnSync(resolveNshBinSync(), process.argv.slice(2), { stdio: 'inherit', env: process.env });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
