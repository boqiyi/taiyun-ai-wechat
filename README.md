# 苔云AI公众号写作

这是苔云AI的公众号写作 Skill。它从选题与原始来源核验开始，完成标题、成稿、完整 humanizer、独立文字和视觉审稿、封面与图文排版。产出标准 Markdown、配图和排版配置，也可以将审过的文章保存到你自己的微信公众号草稿箱。

## 在 Windows 上使用 Codex

需要 Git、Python 3.10+ 和 Bun（项目锁定 1.3.14）。仅微信草稿功能需要 Microsoft Edge 和可登录的公众号。选题检索、配图和独立审稿需要 Codex 会话能使用对应工具。工具缺失时，交付会标明尚未完成的步骤。

```powershell
git clone https://github.com/boqiyi/taiyun-ai-wechat.git
Set-Location taiyun-ai-wechat
bun install --frozen-lockfile
python -m pip install -r requirements.txt
```

在 Codex 中把克隆后的仓库作为项目打开并新建会话。从技能菜单选择「苔云AI公众号写作」，或输入 `$taiyun-ai-wechat` 后说明题目、面向谁写以及原稿归档目录。仓库中的 `.agents/skills/` 是项目级入口，需和根目录文件一起保留。可以这样发起一次任务：

> $taiyun-ai-wechat 写一篇面向普通读者的 AI 工具入门文章，原稿存到 D:\公众号原稿。只做本地交付。

## 只交付本地

用户提供自己的绝对归档路径。文章、封面和正文图片先在临时工作目录完成，归档中的图片保存在 `attachments/`，正文使用相对链接。已有原稿原位更新时，会先保存归档目录中的本地 Git 状态。

已有 Markdown 与封面时，也可以直接运行交付脚本：

```powershell
python -B scripts/deliver_article.py --article "D:\待交付\文章.md" --cover "D:\待交付\封面.png" --title "示例标题" --archive-dir "D:\公众号原稿" --theme warm
```

## 保存到你自己的微信公众号草稿箱

1. 用实际的公众号昵称检查连接。桥接器会创建或复用独立浏览器目录。若 Edge 未被自动选中，或需指定另一个 Edge 安装路径，按[连接配置](references/wechat-interface.md#固定连接与诊断)填写专用浏览器配置，并在下列命令中使用同一个 `--connection-config`。
2. 在专用 Edge 打开的微信公众平台完成扫码和必要验证。重跑检查，确认回执的 `status` 为 `ready`，`account_name` 与目标昵称一致。
3. 文字和视觉审稿完成后，在 Codex 中明确授权保存这篇草稿，或在终端运行第二条命令。以回执中的 `saved` 和实际草稿 ID 为准。保存状态待确认时，按[交付接口](references/delivery-interface.md#持久连接时限与保存状态)用同一操作 ID 和账号对账。
4. 在微信后台重开同一草稿，检查标题、正文、图片和摘要。用正文前的封面图设置独立封面，然后删除正文中重复的那张。发布前用微信手机预览检查换行、图片与提示词复制。草稿保存和公开发布是两个步骤。

```powershell
bun scripts/wechat_bridge.ts check --account-name "你的公众号昵称"
python -B scripts/deliver_article.py --article "D:\待交付\文章.md" --cover "D:\待交付\封面.png" --title "示例标题" --archive-dir "D:\公众号原稿" --theme warm --account-name "你的公众号昵称"
```

连接文件、浏览器会话及草稿回执放在本机 `.state/wechat/`。把运行状态和原稿留在本地。需要对原草稿更新或查询后台数据时，见[微信桥接接口](references/wechat-interface.md)与[交付接口](references/delivery-interface.md)。

## 本地开发与许可

```powershell
python -X utf8 -B -m unittest discover -s tests -p "test_*.py"
bun test
bun run typecheck
```

可在交付命令加 `--dry-run` 检查临时交付包和排版。模拟输入、归档路径和进度文件使用临时目录。文字和图文审查详见[编辑指南](references/editorial-guide.md)与[排版指南](references/mdnice-layout.md)。

本项目原创部分使用 [MIT 许可证](LICENSE)。随包的 [BigPeng 标题技能](skills/bigpeng-hot-gzh/LICENSE)、[humanizer-zh](skills/humanizer-zh/LICENSE)、[宝玉微信桥接代码](licenses/baoyu-wechat-MIT)和[字体](assets/fonts/README.md)沿用各自的版权声明与许可证。[来源与归属](references/sources.md)。

## 关注苔云AI

如果这个 Skill 对你有用，欢迎扫码关注苔云AI。

<img src="assets/taiyun-ai-wechat-qr.png" width="258" height="258" alt="苔云AI微信公众号关注二维码">
