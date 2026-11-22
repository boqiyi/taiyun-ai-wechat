# 苔云AI公众号写作

这是苔云AI的公众号写作 Skill。它从选题与原始来源核验开始，完成标题、成稿、完整 humanizer、独立文字和视觉审稿、封面与图文排版。产出标准 Markdown、配图和排版配置，也可以将审过的文章保存到你自己的微信公众号草稿箱。

## 成品长什么样

[《双11，先让AI劝退你的购物车》](https://mp.weixin.qq.com/s/VMq6laPczvSryOU6jv13ZQ) 从一个具体场景切入：地铁上听不清播客，耳机还没坏，要不要趁降价换旗舰？文章先把「买哪款」改成「我缺什么」，再用一段可复制的提示词和一张解释图，让读者按自己的情况判断先调设置、去试戴，还是换设备。原文还给了可以套用到其他商品上的提问模板。

![《双11，先让AI劝退你的购物车》已发布封面，蓝色机械手拦住购物车](assets/examples/double-11-cover.jpg)

<details>
<summary>展开看手机宽度下的正文、提示词与解释图</summary>

<img src="assets/examples/double-11-excerpt.png" alt="微信原文截图。以通勤耳机为例，先写清需求，再比较购买和不买的方案。" width="390">

</details>

## 在 Windows 上部署

1. **安装工具。** 安装并登录 [Codex 桌面版](https://help.openai.com/en/articles/20001276-moving-to-the-new-chatgpt-desktop-app)，再安装 [Git for Windows](https://git-scm.com/install/win) 和 [Python 3.10 或更新版本](https://www.python.org/downloads/windows/)，安装后打开新的 PowerShell。按 [Bun 官方安装文档](https://bun.sh/docs/installation) 安装 Bun。项目使用 Bun 1.3.14 验证。
2. **检查版本。** 在 PowerShell 里确认 Git、Python、pip 和 Bun 都能运行：

   ```powershell
   git --version
   python --version
   python -m pip --version
   bun --version
   ```

3. **克隆仓库并安装依赖。** 在你打算存放 Skill 的目录运行下面的命令。依赖装好后，日常调用直接使用这一份仓库。

   ```powershell
   git clone https://github.com/boqiyi/taiyun-ai-wechat.git
   Set-Location taiyun-ai-wechat
   bun install --frozen-lockfile
   python -m pip install -r requirements.txt
   ```

4. **在 Codex 打开项目。** 选择刚克隆的整个 `taiyun-ai-wechat` 文件夹，新建会话。从技能菜单选择「苔云AI公众号写作」，或直接输入 `$taiyun-ai-wechat`。选题检索、配图和独立审稿需要 Codex 会话具备相应能力。

## 推荐用 Obsidian 存原稿

如果已有 Obsidian 仓库，在仓库内建一个「公众号原稿」文件夹。如果从零开始，建好归档文件夹后，在 Obsidian 的仓库管理中选择「打开文件夹作为仓库」。这两种方式都可以用同一个路径告诉 Codex 原稿存到哪，例如 `D:\我的笔记\公众号原稿`。 [Obsidian 库管理](https://obsidian.md/help/manage-vaults)

文章以标准 Markdown 保存，封面和正文插图放在旁边的 `attachments/` 文件夹，原稿用相对路径引用图片。用 Obsidian 打开原稿就能回看图文。移动归档时一起移动 Markdown 和附件目录，后续要修改也可以直接指向这份原稿。

## 第一次说清设置，后面直接交代任务

**第一次**告诉 Codex 写什么、归档到哪里和怎样交付。下面是一条只做本地交付的示例：

> $taiyun-ai-wechat 写一篇面向普通读者的 AI 工具入门文章。原稿和图片归档到 D:\我的笔记\公众号原稿，这次只做本地交付。

**同一会话里再写**，继续引用 Skill，说本次任务即可：

> $taiyun-ai-wechat 写一篇教读者用 AI 整理访谈逐字稿的文章，给一个可复制的提示词。

新开会话时，首次请求里再带上原稿目录。需要保存到微信时，在**本次请求**里说「保存到微信公众号草稿箱」，首次连接或新会话加上公众号昵称。同一会话已确认的昵称可以沿用。安装好的依赖、专用浏览器的登录和连接配置可以复用。

## 只交付本地

用户提供自己的绝对归档路径。文章、封面和正文图片先在临时工作目录完成，归档中的图片保存在 `attachments/`，正文使用相对链接。已有原稿原位更新时，会先保存归档目录中的本地 Git 状态。

已有 Markdown 与封面时，也可以直接运行交付脚本：

```powershell
python -B scripts/deliver_article.py --article "D:\待交付\文章.md" --cover "D:\待交付\封面.png" --title "示例标题" --archive-dir "D:\公众号原稿" --theme warm
```

## 可选配置：保存到自己的微信公众号草稿箱

准备好 Microsoft Edge 和自己的微信公众号。第一次配置时完成以下步骤，之后可复用同一个专用浏览器。登录过期时重新扫码。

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
