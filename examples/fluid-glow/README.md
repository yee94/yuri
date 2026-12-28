# Fluid Glow

Fluid Glow 是 Yuri Native 桌面的可选 WGSL 流体光晕插件。光晕由插件独立控制，拼豆继续使用「设置 → 通用 → 对话动态背景」。

## 安装

将下面的条目合并到 Yuri 所连接 OpenCode V2 服务的全局 `opencode.jsonc`，然后在 Yuri 的插件设置中重新加载。[npm 正式包](https://www.npmjs.com/package/yuri-fluid-glow)

```jsonc
{
  "plugins": [
    {
      "package": "yuri-fluid-glow",
      "options": { "speed": 0.27, "intensity": 1, "height": 33 }
    }
  ]
}
```

使用默认参数时可以直接添加 `"yuri-fluid-glow"`。要固定版本，可填写 `"yuri-fluid-glow@0.1.0"`。

## 关闭光晕

在「设置 → 插件」选择 `yuri-fluid-glow` 并删除。想保留安装时，也可在插件的「选项（JSON）」中将 `intensity` 设为 `0` 并保存。直接编辑全局 `opencode.jsonc` 后，可在插件详情里点「重载」。停用后恢复原来的背景与标题栏遮罩，拼豆仍遵循「对话动态背景」设置。

`speed` 为流速，设为 `0` 时显示静态光晕。`height` 为光晕覆盖的窗口高度百分比。其他装饰占用 `window.backdrop` 时，按 Yuri 的槽位优先级显示。[源码及参数范围](https://github.com/yee94/yuri-plugins/tree/main/packages/yuri-fluid-glow#readme)
