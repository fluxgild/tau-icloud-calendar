# AI 编程助手指引

这是 Tau 插件模板。插件用 TypeScript 和 React 编写，构建成一个 ZIP，在 Tau 桌面、Android 和 iOS 上运行。只在用户明确要求时发布或上传插件。

## 开始之前

1. 读 `docs/README.md`，按任务找到对应的文档并读完。所有插件都要先读 `docs/plugin-basics.md` 和 `docs/portability.md`。
2. 读 `manifest.json` 和 `src/index.tsx`，理解现有代码。
3. 以已安装 SDK 的类型（`node_modules/@tau/plugins`、`node_modules/@tau/ui`）为准确认接口和参数，不要编造接口。

## 代码

- 使用 TypeScript/TSX。插件接口从 `@tau/plugins` 导入，界面组件从 `@tau/ui` 导入。
- 插件身份只在 `manifest.json` 中修改，入口沿用 `__PLUGIN_META__`。不要为日常升级修改插件 ID，改了 ID 用户的数据就找不回来了。
- `manifest.json` 的 `targets` 只列插件全部功能都能用的平台。用到的接口在手机上不可用时（见 `docs/portability.md` 的「各平台可用的接口」），只保留 `desktop`。声明了 `android` 或 `ios` 时，只能申请这些权限：卡片、文章、项目、项目文档、待办、日程的 `:read`/`:write`/`:delete`，`flashcards:read`/`flashcards:write`，SDK 声明的 `ai:<能力名>`，以及 `speech:input`；申请其他权限构建会失败。`minAppVersion` 过低时 `pnpm build` 会报出需要的版本，按提示修改。手机上闪卡不能 AI 生成，插件 AI 功能没有选模型的入口，MCP 工具不会出现在手机的对话里。
- 页面用 `context.pages.register` 注册，入口用 `context.navigation.registerEntry` 注册，见 `docs/pages.md`。布局按容器宽度适配，不按平台判断；操作不能只靠悬停或右键。
- 运行状态放在 `create` 返回的闭包或组件里，不放在模块顶层。不要缓存 `context` 留到下次启用。
- 通过 `context` 注册的东西会自动清理；自己创建的计时器、监听、连接交给 `context.register`。异步任务响应 `context.signal`，写回界面前检查 `context.signal.aborted`。
- 网络请求用 `context.fetch` 并检查 `response.ok`；长连接用 `context.websocket.connect`。存储、网络响应、用户配置等外部数据读取后先校验类型。
- 插件代码运行在浏览器环境，不能导入 Node.js 模块；需要 Node.js 时按 `docs/backend.md` 添加本机后台（仅桌面）。
- 编辑器块的渲染代码也用于手机和博客，不要依赖 `activate` 或 `context`，见 `docs/editor.md`、`docs/editor-source-media.md`。块里的图片、视频、音频用 `MediaImage` 等组件显示，存地址的字段写进节点的 `resources`。
- 新写的编辑器块和白板元素声明 `dataVersion: 1`；修改已发布的数据结构时按 `docs/editor-collaboration.md` 或 `docs/whiteboard.md` 提高版本。
- 样式选择器加插件专属前缀；用 Tailwind 时用 `prefix()` 给全部类名加前缀，见 `docs/ui-components.md`。
- 访问用户数据要声明权限并处理 `PluginPermissionError`（见 `docs/permissions.md`）；修改、删除传入 `revision` 并处理 `PluginConflictError`（见 `docs/user-data.md`）。
- 服务提供方的账号配置用配置表单保存，不要存进 `context.storage`。
- 给 AI 的使用说明写成 `skills/<id>/SKILL.md`（front matter 必须有 `description`），构建时自动打包，见 `docs/skills.md`。
- 独立 Skill 包声明 `kind: "skills"` 与 `targets`，不声明代码入口；构建器统一生成格式 4。手机上可以安装独立 Skill 包，脚本文件随包安装但不运行。
- 不要把密钥、令牌或机器特定路径写进源码和插件包。

## 依赖与构建

- 用 pnpm 管理依赖并提交 `pnpm-lock.yaml`，不要混用 npm 或 yarn。
- 保持模板的构建配置和依赖版本，尤其是 `build.mjs` 的 external 列表和 React 版本。只有任务确实需要时才调整构建工具。
- 完成修改后运行 `pnpm build`。如实说明验证结果：构建成功只代表类型和打包通过，不代表功能在 Tau 中可用。
- 当前构建器生成的包通过插件中心或显式支持该协议的开发版安装，不能用 `pnpm install:local` 写入正式目录，见 `docs/getting-started.md` 的「本地安装」。
- 在 Tau 中验证的方法见 `docs/getting-started.md`：验证启用、功能、数据保存、停用和重启后恢复，未验证的项目如实列出。

## 用户可见的文字

- `README.md` 写给第一次使用插件的用户：能做什么、怎么开始、常见问题。不写开发过程、内部实现或迁移历史。`manifest.json` 的 `description` 填一句话简介。
- `CHANGELOG.md` 同样写给用户：每个版本以 `## 版本号` 开头，逐条写用户能感知的变化，用界面上的叫法。不写 SDK、构建、仓库、CI、内部模块或字段。没有可感知的变化时只写「维护更新，使用上没有变化」。
- 发布前同步 `manifest.json` 和 `package.json` 的版本，流程见 `docs/release.md`。

## 安全与测试数据（v1.0.1 起为硬性要求）

- **禁止把真实个人数据写进代码、测试、示例或文档**：Apple ID、App 专用密码、iCloud DSID
  （CalDAV 路径里的长数字段）、真实日历或日程名称、真实 Tau 的 id 与 calendar id、
  分享链接、截图。测试一律用自造数据，DSID 一律用 `1000000001`。
- **凭据只走 `context.secrets`**：界面层负责读写，后台经由一次性的 `session.open` 拿内存里的
  副本。不得把密码写进 `context.storage`、普通文件、日志、错误讯息或 `process.argv`；
  安全存储不可用时要明确报错，不许退回明文，也不许自己发明加密。
- **凭证只能送去白名单服务器**：所有对外请求必须经过 `src/caldav/url.ts` 的
  `resolveSafeUrl` / `assertSafeUrl`（只准 https、只准 Apple iCloud 域名、不准 userinfo 与
  自定义 port），重新导向要逐跳重验。任何「先 fetch 再说」的新代码都是 bug。
- **读不完整就不允许破坏性操作**：远端或本地读取失败、超时、限流、解析失败时，这一轮不得
  删除日程、解除配对或更新 baseline hash。删除一律经 `mayDelete` 的条数／比例两道闸门。
- **对外文字先遮蔽**：离开后台的 Apple ID、DSID、href、Authorization 都要经过
  `src/backend/redact.ts`；不要回传原始 XML/ICS/HTTP body 或未知异常的完整 message。
- **打包前必跑检查**：`node build.mjs` 已内建 `scripts/verify-package.mjs`（allowlist +
  内容规则）。新增要打包的文件时，同步更新该脚本的白名单，不要放宽规则来让构建通过。
- 测试用 `pnpm test`（`node tests/build-and-run.mjs`）；不得用真实 iCloud 账号做破坏性测试。
