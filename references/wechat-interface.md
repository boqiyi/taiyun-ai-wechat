# TypeScript 微信公众号浏览器桥接

入口：`bun scripts/wechat_bridge.ts check|latest|publish|update|reconcile`。stdout 只有一个 JSON 对象和换行；vendor 日志及 worker 日志写 stderr。没有 Git 提交、文章归档或外部消息通知功能。

## 固定连接与诊断

所有命令与交付脚本统一加载 `.state/wechat/connection.json`，用 `--connection-config ABS\connection.json` 可指定另一份。首次缺省配置固定当前找到的可执行文件和原 `.state/wechat/runtime-profile`；后续不随默认浏览器变动。

```json
{"mode":"dedicated","executable":"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe","profile":"自行选择的专用浏览器目录"}
```

显式接入已开放的控制入口：`{"mode":"cdp","endpoint":"http://127.0.0.1:9222"}`（也可浏览器WebSocket）。该模式失败直接报错，不另开浏览器。专用模式根据实际进程命令行/profile/debug端口复用；新启动保存 `session.json`，通过CDP浏览器命令行再次核对profile/端口/进程。已有专用profile却无调试能力时报冲突，不清空profile、不终止用户浏览器、不复制默认profile Cookie。

诊断依次记录 `find_session → launch_browser → wait_debug_port → connect_cdp → find_wechat_page → check_login → verify_nickname`，含开始/结束/耗时/失败。启动记录PID、错误及退出状态、有限stderr。父子IPC与独立 `--progress-file` 同步；默认 `.state/wechat/diagnostics/`。回执给出current_stage、last_completed_stage及诊断路径。日志/回执过滤认证头、Cookie、token及带凭据URL。配置、profile、待确认操作和恢复材料不进入清理名单。

`--deadline-ms` 是与Python外层共用的Unix毫秒截止时间；阶段只消耗剩余预算。到期停止轮询、关闭连接与尚未打开的WebSocket；CDP命令发送前和浏览器执行保存前再次查截止时间。后台已接受的保存可能随后完成，取消不会撤销它，结果仍待确认。

扫码时在专用Edge的登录页完成扫码/验证码，再使用同配置重跑check。普通Edge已登录不代表可以接管。桌面DevTools作为显式替代时，先由宿主确认Win32窗口和Console可读/可控，实际查看焦点，再执行无副作用的来源、昵称及随机唯一回传标识探测；导航或换窗口后重查。能力不齐立即停止，此路径不能以发送快捷键成功作验收。

执行记录在首次连接前写入executions；内容指纹操作在读取baseline前落盘。编辑器打开前保存可能持久化边界（后台可能自动保存）。`save_state` 为 `not_attempted/pending_confirmation/saved`；不确定仅reconcile原操作。首次保存前且有完整未保存证据可用原operation重试。历史缺操作记录时读取交付回执和后台列表，保存recoveries报告，证据不足仍待确认。取得ID后必须重开同ID检查文字、独立上传图片标识与顺序；假分隔图片排除，微信CDN同资产尺寸变化规范化，不以数量代替核验。

## 更新既有草稿

`update --draft-id ID --expected-content-hash SHA256` 与publish相同接收markdown/title/theme/operation-id，并可选 `--layout ABS\layout.json --run-dir ABS\taiyun-run-ID`。纯格式更新保持正文可见文字、图片及顺序、标题、摘要、作者与封面设置不变；先读取目标并用导出的 `draftContentFingerprint` 生成旧指纹，再经审查保存。该指纹绑定规范可见文字、图片顺序及非正文设置，忽略微信注入的运行时图片检测属性；排版另有样式指纹。账号、目标ID或内容不一致时停止。

update不调用新建流程，保存前再次检查后台内容；操作持久记录pending/saving状态，超时或重复运行默认只核对同一ID。`--update-mode formatting|content` 默认formatting；content允许用户授权的标题、正文和图片修订，摘要、作者与卡片设置仍保护。`--resume-before-save` 的严格边界见交付接口；已进入saving/verifying及超时记录不能借此再次保存。saved要求回读同一草稿的内容、图片和样式符合预期，不以保存按钮或toast认定成功。publish原有拒绝覆盖规则继续保留。`--dry-run`只模拟，不写真实账号或state。

2026-11-03实号发现隐藏textarea#title有值而可见标题框为空。新界面填写 `.title-editor__input .ProseMirror[contenteditable=true]`，兼容旧版可见textarea；控件须有实际宽高。正常输入触发模型更新并失焦，保存前核验可见文字，保存后重开同ID，同时核对后台列表存储标题。首尾空白规范化后比较，保留原值证据；隐藏字段单独有值不能通过。

标题输入前检查控件中心是否被遮挡；仅对精确识别的“路线指南”教育弹窗（`.education-dialog` 内正文标题及“我知道了”按钮）正常关闭后复查。未知遮挡抛出带 `EDITOR_BLOCKED` 的错误，点击后焦点或选区不在标题内抛出带 `TITLE_FOCUS_MISMATCH` 的错误，两种情况均不发送全选和输入。输入后等待可见标题与底层值同步。修复弹窗处理不改变已有 `pending_confirmation` 操作的保存证据；仍只核对原操作，不能因此重投或更换操作ID。

后台页面处于非活跃状态时，异步fetch与计时器可能停滞。读取API、打开目标编辑器及嵌套回读后，激活实际操作页再继续。内容更新可能触发微信中间自动保存：仅将精确相同的本次已留证内容识别为自己的自动保存，第三种内容仍停止。正文替换复用同一套清空选区、折叠光标和完整InputEvent的插入路径；恢复前验证整段文字和真实图片，不依据execCommand返回true判断正文完整。

正文读回可在克隆DOM中排除精确识别的原生引用字数提示，避免把编辑器UI计入作者正文；这只解决内容提取，不能忽略或隐藏平台校验。出现引用超限或“多媒体插件校验出错”时，定位实际提示及对应节点并处理，不能仅凭过滤后的正文、样式匹配或保存成功判定可交付。原创提示词可以保留引用块；超限时按文章需要压缩为单个不超过300字的块，或按不同内容职责分成多个各自少于300字的块，保留必要内容并留字数余量，不作机械接续。具体见[mdnice指南](mdnice-layout.md#引用与可复制提示词)，其他多媒体错误另查实际原因。

## 父模块调用

```powershell
bun scripts/wechat_bridge.ts publish --account-name "示例公众号" --markdown "ABS\article.md" --title "标题" --theme warm --operation-id SHA256 --state-dir "ABS\state"
bun scripts/wechat_bridge.ts reconcile --account-name "示例公众号" --operation-id SHA256 --state-dir "ABS\state"
bun scripts/wechat_bridge.ts check --dry-run
bun scripts/wechat_bridge.ts latest --dry-run --fixture tests/fixtures/wechat/latest.json
```

`--state-dir` 默认仓库 `.state/wechat`，新建的独立 Edge profile 在其 `runtime-profile` 下，operation 在 `operations` 下。仓库 `.state/` 已被忽略。不读取用户默认浏览器 profile、AppSecret 或全局 baoyu 账号配置。`--timeout-ms` 默认 120000，允许 100–600000；CLI worker watchdog 到期会终止 worker，每次 CDP 调用也受剩余时限约束。

所有真实命令须用 `--account-name "账号昵称"` 显式指定目标账号。token 存在不足以通过校验：每次后台连接/读操作前以及实际保存按钮前，都从 `window.wx.commonData.data.nick_name` 读取实际昵称并严格比较。该字段的公开依据为上文数据助手作者源码中的 `nick_name`。昵称缺失返回 `ACCOUNT_UNCONFIRMED`，不一致返回 `ACCOUNT_MISMATCH`，停止后续账号读取或保存；check 回执含实际 `account_name`。operation 也绑定账号名，不能把另一个账号的记录当作缓存复用；历史记录未记账号时停止并要求人工确认，不自动发布。

父模块准备系统 temp Markdown：首个 H1 是标题，随后首图为封面，其余图片按文中顺序排列，可相对 `attachments` 路径。桥接移除首个正文标题；标题以 `--title` 为准。支持 warm/cool，分别读取根目录 `themes/warm-wabi.css`、`themes/cool-tech.css`。不负责封面设计、文章归档或发布到读者。

图片必须为本地文件。桥接仍完整解码图片，拒绝缺失、截断或解码失败的输入；复用上游转换/压缩后再上传。不把缺失图片改为占位符成功；图片上传占位符必须全部替换。HTML 与准备后的图片仅存系统 temp，正常退出会清理。暂不支持远程图片、活动脚本/外部嵌入和 Mermaid 现场渲染，调用方可先导出本地图片。

## 结果与模拟隔离

公共字段：`status, draft_id, url, images:[{name,status}], error:{code,message}|null, live_verified, operation_id`。无 ID/URL 时为 null。

| 命令 | 正常状态 | 含义 |
| --- | --- | --- |
| check | ready / not_ready | 登录 session 是否可用；登录页需要用户自行扫码 |
| latest | ok / unavailable | 最近发布身份和正文必须都可确认；指标可缺失 |
| publish | saved / failed / uncertain / dry_run | saved 需要实际保存并独立回读；输入/保存前校验错误可 failed |
| reconcile | saved / uncertain / dry_run | 只读已有草稿，绝不创建或再次保存 |

`--dry-run` 不打开浏览器、不连接账号、不写 state、profile 或锁文件，不创建草稿。允许系统 temp 中的本地渲染与图片校验。`--fixture FILE` 仅在 `--dry-run` 下合法；否则在任何账号操作前拒绝。check/latest 的 fixture 可以返回 ready/ok，但始终标记 `simulated:true, dry_run:true, live_verified:false`；publish/reconcile 顶层始终是 dry_run，只在 `simulated_status` 和 `simulation` 内呈现模拟 saved/failed/uncertain，顶层 draft_id/url 为 null。没有 fixture 的 check 返回 not_ready，latest 返回 unavailable，含 `DRY_RUN_NO_FIXTURE`。

fixture JSON 必须显式带 `account_name:"测试公众号"`（或匹配 `--account-name`），缺失/错号也执行同样的身份拒绝逻辑。check 使用 `ready`；latest 使用 `latest:{latest_confirmed:true,article:{id,title,url,published_at,content},metrics:[...]}`。模拟保存使用 `before_drafts, after_drafts, save_result:{draft_id,url}, save:'ok'|'failed'|'timeout'|'before_failure'`。草稿行是 `{id,title,url,content}`；reconcile fixture 可含 `operation`。这些是测试驱动协议，不是微信接口 schema。持久化重试测试直接向共同事务引擎注入 MemoryStore；CLI dry-run 从不把 fixture 写入真实 state。

## 保存证据与幂等

1. 全目录锁串行化 publish/reconcile；operation-id 只允许 1–128 位 ASCII 字母、数字、下划线或连字符，兼容 SHA256。锁持有进程已退出时可回收；无法确认持有者时返回 BUSY。
2. 先持久化执行记录与内容操作，再读取现有草稿baseline；编辑器前持久化可能保存边界。无法读取 baseline 就不尝试保存。
3. 复用固定上游编辑器的本地适配，文章包经原生素材库逐张上传并核对文件与CDN像素绑定，再插入真实素材；封面是第一张。具体证据与恢复条件见[交付接口](delivery-interface.md#图片上传与保存前恢复)。发布调用显式传 `submit:true`，并实际点击 `#js_submit button`。durable beforeSave hook 先记录 saving，再点按钮。
4. 保存前拒绝已经有 appmsgid 的编辑器，防止覆写旧草稿。点击按钮、toast 或 URL 本身均不是 saved 的充分条件。必须出现非空、非 0、不同于 baseline 的 ID，并从草稿列表独立回读唯一匹配的新 ID、标题、完整规范化正文及图片资产与顺序。
5. 保存尝试开始后任何失败、超时或无法确认均保存为 uncertain；pending/uncertain 重调 publish 只执行 reconcile，不再点保存。saved 重调直接返回缓存；相同 ID 对不同内容/主题返回 OPERATION_CONFLICT。输入指纹包括主题、标题、渲染正文和图片内容哈希。
6. reconcile 使用 baseline 排除旧草稿，再按正文/标题/图片核验；不能唯一确定时保留 uncertain。没有可靠证据的未保存状态不会自动转成“可以重新发布”。CLI 中断留下的 pending 也走此路径。

草稿列表读取 `GET /cgi-bin/appmsg?action=list_ex&begin=N&count=20&type=77`，要求 `base_resp.ret===0`，支持实号平铺 `app_msg_list` 和旧版 `app_msg_info.item`；article ID 为 `app_id`/`appmsgid`，正文来自条目本身或 `multi_item[].content`。正文未出现在列表时，打开相应已有草稿的编辑页面只读 `.rich_media_content .ProseMirror`，不点保存。最多扫描500条；无法完整扫描时uncertain。接口变化时须重新核对后端响应及回读结果。

## latest：后台路径、源码依据与口径

所有账号请求均在用户已经登录的浏览器 session 中，通过 CDP `Runtime.evaluate` 调用同源 fetch，使用当前 token 与浏览器 cookies；只读，不绕过登录/验证码，不接入官方 AppID/Secret 数据接口。第一次需要用户扫码；验证码、非登录页面及时返回明确错误，扫码等待也受 timeout 限制。任何真实命令都需要调用方明确使用非 dry-run 模式。

读取顺序：后台已发布列表 → 后台文章日报 CSV 导出 → 公开文章正文及读/赞 fallback。公开页不是后台统计的替代实现。

### 已证实的已发布 schema

来源：[AlphaHinex/go-toolkit 固定源码](https://github.com/AlphaHinex/go-toolkit/blob/965ae9e442428d1814c5bab0b15f11dc20dff686/wechat-mp/wechat-mp.go)，`getPageData`、`publishInfo`、`parsePageData`。这里只参考协议字段，未复制其代码、cookie 提取或钉钉通知实现。

`GET /cgi-bin/appmsgpublish?sub=list&begin=0&count=10&token=...&lang=zh_CN` 可以返回含 `publish_page = {...}` 的 HTML；也接受 JSON `publish_page` 包装。只提取 JSON 数据，不执行响应脚本。

```json
{"publish_list":[{"publish_info":"{\"sent_info\":{\"time\":1793433600},\"appmsg_info\":[{\"appmsgid\":1234,\"itemidx\":1,\"content_url\":\"https://mp.weixin.qq.com/s?__biz=...&mid=1234&idx=1\",\"title\":\"标题\",\"read_num\":123,\"like_num\":45,\"old_like_num\":6}],\"msg_id\":1234}"}],"total_count":1}
```

`sent_info.time` 是该来源明确使用的发布时间，不用 create_time/update_time 代替。文章 ID 采用 appmsgid + itemidx/URL idx。按发布时间选首个最新文章。CSV 归因用 URL 的 `__biz/mid/idx` 或精确短链身份，不以标题 join；同名文章不串数据。

| 后台字段 | 输出 | 依据/限制 |
| --- | --- | --- |
| read_num | readers | 上述源码注释明确为阅读人数；保留 backend source 和发布至读取的 snapshot window |
| old_like_num | likes | 点赞人数 |
| like_num | 不映射 likes | 该来源为“在看人数” |
| sent_info.time | article.published_at | 明确发布时间 |
| 推荐阅读、送达人数 | 不映射 impressions | 阅读、送达与曝光口径不同 |

### 后台 CSV 自动读取

来源：[作者的微信公众平台数据助手源码](https://greasyfork.org/zh-CN/scripts/382683-%E5%BE%AE%E4%BF%A1%E5%85%AC%E4%BC%97%E5%B9%B3%E5%8F%B0-%E6%95%B0%E6%8D%AE%E5%8A%A9%E6%89%8B/code)，`var msurl`。仅使用 endpoint 事实，未复制其无明确许可的实现。

`GET /misc/appmsganalysis?action=report&begin_date=YYYY-MM-DD&end_date=YYYY-MM-DD&type=daily&download=1&source=99999999`，附当前 session 的 token/lang。日期窗口为文章发布日至当前上海日期；返回 bytes 在浏览器内优先 UTF-8，非法时尝试 GB18030；CSV/TSV 仅在内存解析，不落盘、不触发系统下载。

字段依据：[wxmonitor 固定源码的 URL_KEYS/CORE_METRICS](https://github.com/johnnywalkerzhu/wxmonitor/blob/0af694816e95539b5867eaf405390449e14b55fb/wxmonitor.py)。独立实现 CSV 解析，采用更严格的字段子集。内容URL/内容url/内容链接/link/content_url 必须唯一匹配该文章，才可采用 阅读人数、阅读用户数、阅读后关注人数、阅读完成率/完成阅读率/读完率；阅读次数和点赞人数仅按显式同名表头采用。source 包含具体原字段，window 包含请求开始/结束及 exported_row 口径。CSV 表头或权限变化时保守缺失。

多日重复文章行不会简单求和阅读人数，也不会平均完读率；多条候选行保守置空。百分号转 0–1 比例；无百分号且大于 1 的完读率尺度不明确，置空。泛化“新增关注人数”“关注人数”不等于阅读后关注。日报仅有账号合计、仅标题或 URL 无法匹配时不归因。

2026-11-02实号home发布卡片已核对六项tooltip标签：阅读人数、点赞人数、分享人数、推荐人数、留言条数、划线人数。按卡片发布URL关联，不把旧like_num在看无条件映射推荐。缺标签保持未知。`latest --article-url 已存URL` 只读补采原发布文章，不能按同标题推断身份。

当前没有足够已核实的字段证据支持 impressions、traffic_sources、account_follows 的自动填值，因此返回 null 及 missing_metrics；已实现真实 CSV 请求，但不会把人工 fixture 的假字段当成平台支持。公开页面仅尝试可见 `#readNum/#js_read_num`、`#js_like_num`，绑定已确认的文章身份，window 为 visible_at_retrieval；模糊值如“10万+”不转成精确数字。已删除假设性的 `data-metric/data-scope` DOM 分支。

### compatible record

```json
{
  "article":{"id":"1234_1","title":"标题","url":"https://mp.weixin.qq.com/s/...","published_at":"2026-10-31T08:00:00.000Z","content_type":"text","content":"完整正文"},
  "metrics":{"readers":{"value":123,"scope":"article","window":{"start":"...","end":"retrieval","aggregation":"backend_snapshot"},"source":"backend:appmsgpublish/appmsg_info.read_num"},"reads":null,"likes":null,"article_follows":null,"account_follows":null,"impressions":null,"completion_rate":null,"traffic_sources":null},
  "retrieved_at":"2026-11-01T00:00:00.000Z","status":"ok","missing_metrics":["reads"],"live_verified":false
}
```

示例的 missing_metrics 只展示一个值，实际返回所有缺项。无法确认 latest 的发布时间/身份，或正文为空/标题与已发布记录不匹配，返回 unavailable、article:null 和全 null 指标。`analytics_errors` 说明 CSV 权限或 schema 缺失；不输出 token/cookies。

## 渲染、依赖与验收

复用固定 commit `1567581c26ec29f4216c6e6835415bf30343b0e3` 的发布/CDP/图片模块，最小选取文件；未下载整仓库。`vendor/baoyu-wechat/SOURCE_MANIFEST.json` 包含上游路径、SHA256、Git blob SHA1、本地 SHA256、改动说明及独立 schema 参考。MIT 保存在 `licenses/baoyu-wechat-MIT`。

baoyu-md 的真实 `contentHtml` 节点经适配：标题补 `.content`，保留 figure/figcaption，表格父级补 `.table-container`，列表正文补 `li > section` 并去掉 renderer 手工添加的重复项目符号；随后在 `#nice` 内使用根 CSS 内联，不把 warm/cool 当作上游主题名。移除 renderer 自带 style 节点；HTML 不依赖粘贴后仍存在外部 CSS。

Node/Bun 原生子进程不经过 shell，使用本机 Bun，不通过 npx 临时下载运行时。Windows 路径原样作为 argv，PowerShell 单引号正确转义、UTF-8 读取，原生 helper 隐藏窗口且有超时。CF_HTML 用 UTF-8 字节偏移并通过 MemoryStream 写原生 HTML Format，避免 Windows Forms SetText(Html) 的 ANSI 编码损失。HTML剪贴板读取验收检查原生字节，不使用会按 ANSI 解码的 GetText(Html)。发布核心使用 CDP 插入 HTML/文件上传，不依赖全局键盘焦点。

直接依赖在 package.json 固定，bun.lock 锁定传递依赖。baoyu-md@0.1.1 的发布 types 指向整棵源码，包括缺失的可选 infographic 类型；本地 `baoyu-md.d.ts` 只声明实际使用的两个公开 API，运行时仍调用原包官方 CJS 导出。不是替换渲染器或 stub。Jimp 采用所需方法的结构类型，避免其发布泛型的 read/new 返回类型冲突。

本地验收命令：

```powershell
bun test tests/wechat_bridge.test.ts
bunx --no-install tsc --noEmit --skipLibCheck --module esnext --moduleResolution bundler --target es2022 --allowImportingTsExtensions --esModuleInterop --types bun scripts/wechat_bridge.ts tests/wechat_bridge.test.ts
```

测试覆盖 DOM/API schema、后台 list/CSV 真实路径的本地 fetch 模拟、保存成功/失败/超时、uncertain 重试、图片顺序/坏图、两套 CSS、Unicode 路径、零 state dry-run、单 JSON stdout、导入无副作用和 manifest/import 闭包。Windows 测试实际 spawn 隔离的 headless Edge，只打开本地 fixture，执行 CDP 文件上传与保存回读，并检查剪贴板 Unicode 原生字节。


桌面后备操作必须先实际查看当前截图、确认控制台可见并点击空白命令提示行，再用带随机回执标识的只读探测核对焦点与账号；导航、新标签或窗口变化后重新确认。不能仅凭快捷键已发送就粘贴脚本。执行后清空剪贴板。后台自动保存可能在点击保存前分配ID；此时记录该ID并修复/核对同一份本次创建的草稿，不盲目另建。保存后读取计算样式时应包含编辑区域实际绘制的祖先背景；不能把透明白底误报为失去样式，也不能忽略真实异色背景。

后台接口/DOM 会随平台变化；每次结果独立核验，缺失证据会 unavailable/uncertain/null，不能冒充成功。



内部首次交付握手使用一次性attempt_id：Python预写attempt/回执与桥接--attempt-id绑定同operation及截止时间；已有execution、过期或不匹配的attempt不能绕过历史待确认保护。用户日常无需填写此参数。
