# DeepChat

可部署到 GitHub Pages 的多模型聊天网页。支持流式回复、图片附件、Markdown 和 LaTeX、消息编辑与重新生成，以及浏览器本地会话历史。

## 使用

首次打开页面时填写 ChatGPT 或 Gemini 分组的 API Key，至少填一项。聊天请求发送到 api.apikey.fan 的 Responses 接口。填写可选的 Alpha Search Key 后可以联网；DeepSeek Key 用于网页正文读取回退。侧栏的「密钥设置」可更换或清除 Key。

Key 保存在当前站点的浏览器 localStorage 中，不随 GitHub Pages 发布。它们可被当前浏览器中有权访问该站点存储的代码读取。对话保存在 IndexedDB 中。

## 本地运行

使用 Node.js 22，在项目根目录运行 npm ci 和 npm run dev。运行 npm run build 可构建到 dist。

## GitHub Pages 部署

将源码提交到新仓库 main 分支，保留 .github/workflows/pages.yml。在 Settings → Pages → Source 选择 GitHub Actions，运行 Deploy DeepChat。无需配置 Actions Secrets，也无需上传本地配置文件、node_modules 或 dist。
