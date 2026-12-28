# Fluid Glow

Fluid Glow 是 Yuri Native 桌面的内置 WGSL 流体光晕。在「设置 → 通用」切换「对话动态背景」，顶部光晕与拼豆会一起开启或关闭。已配置的旧 Fluid Glow 插件可从全局 `opencode.jsonc` 移除。

## 旧版 Yuri 的插件安装

支持 WGSL 装饰但尚未内置光晕的 Yuri Native 桌面版本（从 `0.4.7-beta.24` 起）可使用 npm 包。将下面的条目合并到所连接 OpenCode V2 服务的全局 `opencode.jsonc`，然后在 Yuri 的插件设置中重新加载。[npm 正式包](https://www.npmjs.com/package/yuri-fluid-glow)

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

启用后沿用当前主题和拼豆动画设置。`speed` 为流速，设为 `0` 时显示静态光晕。`intensity` 为强度，设为 `0` 时停用整项装饰。`height` 为光晕覆盖的窗口高度百分比。其他装饰占用 `window.backdrop` 时，按 Yuri 的槽位优先级显示。停用插件可恢复先前的背景与标题栏遮罩。[源码及参数范围](https://github.com/yee94/yuri-plugins/tree/main/packages/yuri-fluid-glow#readme)
