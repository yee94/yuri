# Swarm 时序 TDD 准入检查器

按 `docs/specs/swarm/07-temporal-tdd.md`（含 Tandem 002 `TR01–TR10`、Folio 007 `FR01–FR10`）校验三仓 32 项时序测试的真实执行证据。无外部依赖、Bun 直接运行；未实现或无证据的编号默认报未通过，不生成虚假通过结果。

## 最简证据提供方式

1. **JSONL 文件（推荐）**：每仓输出 `.jsonl`（1 行 `meta` + 独立 `red` 行或内嵌 `case.red` + 逐条 `case` 行）：
```jsonl
{"kind":"meta","repo":"yuri","stage":"merge","versions":{"tandem":"0.2.0@<sha>","folio":"0.7.0@<sha>","yuri":"0.4.9@<sha>"},"preflight":{"tandemLinkAdmission":"passed","mirrorLibMatch":true,"mirrorScenarios":2,"skipped":0}}
{"kind":"red","id":"YR01","variant":"forward","seed":0,"testName":"YR01 forward: default relay","failureKind":"behavior_mismatch","schedule":["t0:open"],"firstMismatch":"step1","expected":1,"actual":0}
{"id":"YR01","variant":"forward","testName":"YR01 forward: default relay","status":"passed","attempts":1,"seeds":[0,1],"assertions":4}
```
2. **测试日志内嵌行**：测试里输出 `TEMPORAL_EVIDENCE <JSON>`，直接把 `bun test ... | tee yuri.log` 喂给 `verify`。
3. **直接消费测试 runner 原始输出**：`--test-output yuri=yuri.log` 自动解析 `bun test`/`blood test`/TAP 的状态与测试名（支持 `[variant=...]`、`[seeds=0..31]`、`[assertions=N]`）；缺失的 `meta`/版本/红灯/种子不会伪造，按规则拒收。

## 常用命令

在仓库根目录执行 `YURI_SWARM_SDKS_REQUIRED=1 bun run --cwd packages/web build:gateway`，再执行 `bun packages/web/scripts/test-swarm-release.mjs`。后者核对锁文件和构建产物，从相同归档取出目录服务需要的 `tandem-link`，用 Bun 的 JUnit 输出检查 YR01–YR12 各有带断言的通过记录，并分别检查关闭运营中继的单跳和双跳。任何跳过都会失败。这一步只验证当前平台的网关用例。手机 VPN、三仓时序变体、红灯记录和性能对照需要独立证据。

```bash
bun test scripts/swarm-temporal/gate.test.ts                         # 自测（合成证据 + vitest 导入）
bun scripts/swarm-temporal/cli.ts manifest                           # 查看 32 项清单与能力门禁
bun scripts/swarm-temporal/cli.ts commands                           # 查看三仓测试命令与环境变量
bun scripts/swarm-temporal/cli.ts verify tandem.jsonl folio.jsonl yuri.jsonl \
  --stage merge --profile merge --target-version tandem=<v> --target-version folio=<v> --target-version yuri=<v>
bun scripts/swarm-temporal/cli.ts verify --mode repo --repo yuri --test-output yuri=yuri.log
```

## 退出码与拒绝条件

- 退出码：`0` 真实准入通过；`1` 未通过或合成/仅开发证据；`2` 参数或解析错误。
- 拒绝项：缺仓/缺编号/缺必选变体、`unimplemented`、空执行集、未知/错仓归属、重复记录/测试归属、显式/隐式跳过（`YURI_TANDEM_NATIVE_LIB` 不一致或镜像场景 `<2`、`TANDEM_LINK_BIN` 仅查存在）、首轮失败后重试（`attempts!==1`）、缺固定种子（`merge 0..31`/`nightly 0..999`）、无事件序列回归、缺断言或睡眠/放宽断言、占位符/冲突/不匹配目标版本、非行为红灯（编译/超时/缺二进制）或红绿失配、`synthetic:true`。
