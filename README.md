# 中国大学MOOC AI 答题助手 (`mooc-review-memory`)

基于 Tampermonkey / ScriptCat 的中国大学MOOC（icourse163）测验与考试辅助脚本。采用 Shadow DOM 独立侧边栏面板，支持自定义 OpenAI 兼容大模型接口（免费额度可用）、本地缓存复用、多模态识图以及防并发延迟勾选。

## 功能特性

- **Shadow DOM 独立侧边面板**：不污染原网页样式，支持一键折叠为悬浮球、实时状态标签与运行日志。
- **自定义 AI 接口**：支持 SiliconFlow（硅基流动）、DeepSeek、OpenAI 兼容接口等，填写自己的 `API Base URL`、`API Key` 与 `Model Name` 即可使用，无需购买任何第三方卡密。
- **智能题型与识图适配**：
  - 适配中国大学MOOC 测验/作业（`.m-choiceQuestion` / `.u-questionItem`）与新版考试（`[class*="moocQuestionContainer"]`）。
  - 自动提取题干图片发送给多模态模型；若当前模型不支持识图，自动降级为纯文本重试。
  - 自动识别判断题图标（`u-icon-correct` / `u-icon-wrong`、`✔` / `✘`），避免选项乱序导致反选。
- **本地缓存与防并发**：按归一化题干与选项内容缓存解答，重做同题秒出；每次自动勾选后间隔 `1500ms`，避免触发平台并发限制。
- **辅助功能**：支持非认证学习显示测验成绩与解除页面复制限制。

## 安装与使用

1. 安装浏览器扩展 [Tampermonkey](https://www.tampermonkey.net/) 或 [ScriptCat](https://scriptcat.org/)。
2. 打开本仓库中的 [`mooc-review-memory.user.js`](mooc-review-memory.user.js) 点击 Raw 安装，或新建脚本复制全部内容保存。
3. 打开中国大学MOOC 测验或考试页面，点击右侧面板右上角 `⚙` 填入 `API Base URL`、`API Key` 和 `Model Name` 并保存。
4. 点击 **「开始答题」** 即可逐题求解并标注/勾选。

## 免责声明

本项目仅供个人学习与前端技术研究使用，请遵守所在学校与平台的相关规定，勿用于违规用途。
