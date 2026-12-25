# Fluid Glow

这是独立的 Yuri NSH Desktop GUI 插件。复制整个目录即可使用，无需安装依赖。需要支持 `shader` 和 `overlay` 的客户端。将下列条目合并到所连接服务的全局 `opencode.jsonc`，路径换成插件目录的绝对路径。

```json
{
  "plugins": [
    ["/absolute/path/to/fluid-glow", { "speed": 0.27, "intensity": 1, "height": 33 }]
  ]
}
```

启用后沿用当前主题。`speed` 为流速，设为 0 时显示静态光晕。`intensity` 为强度，设为 0 时撤销整项装饰。`height` 为窗口高度百分比。停用插件可恢复先前的背景与标题栏遮罩。

`gui-experimental.cjs` 内含从 yuri-x 的 `desktop-chat-ambient.tsx` 提取的流体着色器、配色和静态渐变。`overlay: true` 保留用户的拼豆开关。其他插件若也占用 `window.backdrop`，仍按 Yuri 的槽位优先级择一显示。仅加载可信来源的插件和着色器。
