# 图文交付接口

在系统临时目录完成正文、封面和正文图片后调用：

```powershell
python -B scripts/deliver_article.py --article "文章绝对路径" --cover "封面绝对路径" --title "选定标题" --theme warm --archive-dir "ABS\公众号原稿"
```

`--theme` 为 `warm` 或 `cool`，按题材选择；`--archive-dir` 指定你自己的绝对归档路径，`--state-dir` 默认项目 `.state/wechat`。先运行 `bun install --frozen-lockfile` 和 `python -m pip install -r requirements.txt` 准备依赖。

可选 `--layout "ABS\layout.json"` 覆盖文章配色、字号、间距、strong和blockquote样式，格式见[排版指南](mdnice-layout.md)。配置与回执写入 `.state/wechat/deliveries/<operation_id>/`，不在项目保存文章成品。操作标识包含layout，桥接指纹还包含实际渲染样式；纯加粗/颜色变化不会命中旧样式缓存。

## 持久连接、时限与保存状态

有用户授权保存草稿时，交付命令须加上 `--account-name "你的公众号昵称"`。省略该选项时，正常交付只归档本地原稿，独立回执保存在 `.state/wechat/local/`。


`--connection-config "ABS\connection.json"` 原样传递给桥接 publish、update、reconcile；首次显式配置在 `deliveries/<operation_id>/request.json` 固定绝对路径，省略时保持桥接的 state-dir/connection.json 默认配置。后续省略参数沿用原选择，显式改成另一配置则拒绝。profile、config、state 和实时 progress 必须在临时 run 外保存。Python 不复制登录凭据、不扫描 profile 内容。

`--timeout-ms` 默认 240000，范围 100–600000；`--deadline-ms` 是 Unix epoch 毫秒。Python 取二者较早的结束时间，连同原 timeout 传给桥接，让父子共用截止时间。外层等待截止时间之后额外 5 秒收集桥接诊断；超时收尾只终止这次 Popen Bun supervisor 和直接子进程中命令、operation、progress 路径都匹配的 Bun worker PID。不会使用 `taskkill /T`，不会终止浏览器；进程识别失败单独写入 `worker_cleanup.errors`。Windows 通过限定 ParentProcessId 的 CIM 查询核对 worker；Linux 使用 `/proc`。其他系统若无法识别 worker，会报告清理失败并保留恢复材料。

进度使用 `--progress-file "ABS\new-progress.json"`，也支持 `WECHAT_BRIDGE_PROGRESS_FILE`；每次调用应使用新文件，默认自动生成 `deliveries/<operation_id>/progress-<id>.json`。快照含 `current_stage`、`last_completed_stage`、`error`、`events`；即使 stdout 残缺或超时仍读取此文件并写入 publication。独立文件、错误、嵌套事件及 stderr 均过滤 Cookie、Authorization、token、secret、password、session_key 等凭据和值，以及 URL 中的用户名密码；回执只保留配置路径。

调用桥接前 fsync 持久保存 `receipt.json`、`request.json`、`attempt.json` 和 operation_id。无法落盘则不调用桥接，仍尝试本地归档并保留恢复包。相同 operation 以后只 reconcile，不因操作记录缺失、超时、响应不完整或进程中断自动重建。只有有 draft_id 且无保存错误的 saved 回执表示保存成功；明确的保存前失败可为 `save_state:not_attempted`，证据不足统一为 `status:uncertain, save_state:pending_confirmation`。TIMEOUT 和 OPERATION_NOT_FOUND 均不能证明未保存。

无需文章素材的只读恢复入口：

```powershell
python -B scripts/deliver_article.py --reconcile --account-name "示例公众号" --operation-id "原operation_id" --state-dir "ABS\state" --connection-config "ABS\connection.json"
```

遇到待确认的保存操作时，使用相同的 `--operation-id`、`--account-name` 和原连接配置执行 reconcile。仅本地恢复使用原恢复包 `article.md`、封面和可选 layout，加 `--archive-only`；此模式不调用桥接，不改已有公众号待确认记录。

## 整次运行与收尾

任务开始先执行 `python -B scripts/run_workspace.py begin`，使用返回的 `run_dir` 处理研究、工作稿、图片和预览。交付时提供 `--run-dir "ABS\taiyun-run-ID"`，交付子包和渲染文件均纳入这次目录。临时目录有owner文件和目录外持久ledger共同证明归属，不通过名字猜测或批量扫描清理。

最终交付回执持久保存后，调用 `python -B scripts/run_workspace.py finalize --run-dir "ABS\taiyun-run-ID" --article-dir "回执package_dir" --receipt "ABS\receipt.json" --durable-files "ABS\artifacts.json"`。`--durable-files` 映射JSON的键是run内相对文件路径，值为字节完全相同的持久绝对路径，覆盖规范化原稿、全部附件、layout和存在的 `.taiyun-package.json`（后者已复制到deliveries状态目录）。`--evidence-files` 可省略或提供空对象；如提供条目，仍验证路径和内容，清理重试沿用已核验的映射。审稿过程材料只在本次临时目录处理，收尾清理，无需持久化复盘文件。finalize验证哈希、归属和链接边界后自动清理整个run，不再询问许可；返回独立cleanup结果并持久保存ledger。

归档失败或公众号 pending_confirmation 时，finalize 保留 article.md、attachments、其他被正文引用的本地素材、可选 layout、原包身份 `.taiyun-package.json`和 receipt 恢复包；即使归档 saved，公众号 pending 仍保留。回执报告 recovery_dir。跨日恢复沿用包内 date、layout 与 operation 身份；只恢复本地归档，不重新 publish，公众号待确认另行 reconcile。恢复成功且保存状态明确后以同样证据映射重新 finalize。

清理前后核对 Markdown 本地图片和文件引用、持久副本的引用位置、owner/ledger/目录身份与包 operation 归属；其他任务 owner 或 package 会拒绝清理。run 内出现 `.state`、profile、baseline、持久连接配置或回执指向这些路径时保留并报告错误，且不遍历 profile。仅处理传入的精确 run，不按年龄或文件名前缀扫描别的任务。finalize 不控制进程；预览占用、策略拒绝和删除失败均单独报告，不覆盖 publication/archive。

遗留目录仅用 `adopt --run-dir "精确绝对路径" --durable-files ... --evidence-files ...` 核对已保存成果后登记，再finalize；不扫描或清空系统Temp。

## 指定草稿与原稿更新

用户明确要求优化已有稿件时，在交付命令提供 `--draft-id ID --expected-content-hash HASH`，桥接改走独立update路径；hash由浏览器接口的 `draftContentFingerprint` 计算。`--update-mode formatting|content` 默认formatting，保留原有纯排版限制并复用图片；明确修订标题、正文或图片时选content。content绑定新内容与上传资产，保留摘要、作者、卡片设置。保存前检查后台指纹，发现用户改动停止；保存后重开同ID核对可见与存储标题、文字、真实图片及顺序和样式。超时或待确认默认只reconcile，不另建草稿。

另一个已记录的同账号同草稿待确认更新或修复会阻止新更新；原operation文件缺失但交付或执行记录明确指向该草稿，或者明确是目标未知的更新时，也停止并核对原记录。目标未知的旧发布或对账痕迹未被全局关联，不能据此声称已排除所有历史冲突。现有微信接口的读取、编辑与保存不是服务端原子条件写入，检查只能发现检查点已出现的冲突；提醒用户避免同时在其他会话编辑，不承诺能排除全部并发覆盖。

纯排版回读时，微信可能在原图节点新增 `data-w` 和 `data-ratio`。仅当原快照与原指纹一致、其余图片属性和素材顺序不变、当前同源图片实际加载且新增值与自然宽高吻合时，才接受这两个新增属性；已有值被修改、裁切或来源变化、图片未加载或缺少证据仍不通过。标题、文字、设置和样式各自核验；旧操作缺少原快照时继续严格比较，不能为消除待确认状态而重放操作。

### 图片上传与保存前恢复

文章包先通过原生图片素材库上传，使用图片菜单中的本地上传入口及其专属弹窗文件输入框；不选择页面上第一个file input，也不把正文中的本地预览当成已上传素材。读取实际上传响应，核对浏览器选中文件的SHA256、响应CDN原图与本地图片的完整解码像素、宽高；并发响应按内容绑定，不按响应先后或图片数量认领。字节、像素或尺寸无法对应时停止，不能以近似图片替代。

内容更新逐张把素材绑定保存到原operation的 `material_assets`，全部就绪后重新核对草稿，再替换正文。上传、正文替换、保存按钮和重开回读是不同阶段。重开后在同一编辑器逐张滚动并等待加载，再取得完整快照核对文字、图片资产、顺序和样式；有占位符、data URI或未加载图片时不能报告saved。本地预览及审稿通过不证明后台图片已保存。

显式 `--resume-before-save` 仅用于原操作中已留证的保存前编辑失败：阶段必须仍为prepared，不能已有saving/verifying或曾确认saved；读取结果须仍为原稿，或完整对应这个文章包的中间稿。图片库上传中断时复验并复用逐张素材绑定。旧路径留下的data URI须与包内图片字节一致，占位符须位于完整文章的准确位置；真实CDN节点须有原操作已存绑定或完整上传证据。标题、全文、链接、样式、作者和设置均需匹配；摘要只接受原摘要或从本篇首段准确推导的自动摘要，诊断快照不能授权覆盖任意后改内容。恢复仍使用原operation、原草稿ID和原始基线，恢复原摘要后完整验证再保存；保留原始错误和恢复历史。

失败时先只读核对原操作。若属于上述可恢复状态，继续正常素材库路径和原操作恢复，不因一次工具报错就把补图工作交给用户。确实缺少证据、存在用户后改内容或保存状态不明时，保留最小恢复包并报告具体差异，不能换operation或另建草稿绕过。

单个图片占位符的定向修复目前仅有隔离模拟能力：`inspect-repair` 要求显式账号、草稿ID、文章包、标题、主题及唯一占位符，返回完整快照与包指纹；真实账号的检查是只读，不构成写入授权或素材字节绑定。`repair-image` 只能配合 `--dry-run --fixture` 在内存模拟，真实执行直接返回 `LIVE_REPAIR_DISABLED`，不连接或写入后台。模拟覆盖完整正文、图片位置、样式、链接、设置、并发漂移及原操作不重放；它不证明真实微信编辑器或上传路径已经验证。

通用单图修复仍保持关闭；原内容更新的保存前恢复仅按上节条件执行。微信编辑器可能自动保存，当前没有验证过服务端原子条件写入，不承诺绝对并发保护。本地隔离页面通过不能冒充真实账号端到端验收；本次执行的账号、目标、图片和保存证据分别说明。

中间稿规范化后必须精确匹配原请求的完整文字、图片位置与资产，并保护链接目标及src/data-src一致性；失败快照仅供诊断，不成为覆盖白名单。曾确认saved的操作不再进入恢复保存，即使后续回读失败。复用CDN图片仍须检查complete与naturalWidth，残留占位符、data URI或加载失败拒绝保存。

本地原稿原位更新另加 `--update-archive "ABS\原稿.md" --expected-archive-hash SHA256`。仅允许archive-dir直属原稿，替换前核对旧哈希，在archive-dir直属的本地 Git 仓库正常提交当前状态（尚无仓库时初始化；干净时使用已有提交），再次核对原稿后原位替换。Git 不可用、提交失败或指纹冲突时停止原稿修改，不写入新的文章附件或旧稿副本。回执 `archive.git_commit` 返回修改前提交；不自动推送；原稿只保留通用Markdown重点，公众号特有样式在layout中记录。首次新建调用不改变原有不覆盖行为。

交付报告分别写明正文首图、后台独立封面、摘要、领取资料实物、托管地址、关键词和回复的实际状态，以及是否真实验证领取；读取不到的标为未知。新稿检查摘要是否与选题、标题和正文相符；更新旧稿保留用户已有摘要和设置，发现过期或误带“封面”等字样时报告，不擅自修改。正文首图存在不能证明独立封面已设置；草稿中的领取文案不证明后台回复已配置。

脚本只接受可解码的本地相对图片链接。正文支持标准行内图片、引用式图片、带链接的图片和包含空格/中文的目标路径。代码示例中的图片语法不改写。字数、章节和图片数没有默认下限。

交付包保留一个H1标题，在标题后、正文文字前放置一次选定封面；浏览器渲染将H1作为平台标题处理。正文图片顺序保持不变。附件按内容摘要命名，归档使用相对 `attachments/` 链接；同一交付重试不重复归档，也不覆盖用户后来修改的原稿。

## 返回结果

stdout为JSON，分别报告：

- `operation_id`：日期、原稿和素材计算出的稳定标识，供草稿重试核对。
- `publication`：桥接回执，`saved`（有 `draft_id`）、`failed`、`uncertain` 或 `dry_run`；`save_state` 独立说明 saved、not_attempted、pending_confirmation 或 simulation。待确认包含 `next_action:reconcile, automatic_retry:false`。
- `archive`：`saved` 与原稿/图片路径，或 `failed` 与原因。
- `cleanup`：交付子包的清理结果；整次任务的最终清理以finalize回执为准，不能将子包清理当作全部临时目录已清理。
- `recovery_dir`：归档失败、待确认或回执持久化失败时保留的临时交付包；应告知用户路径。

无论公众号成功、失败还是状态待确认，都尝试归档。明确结果且提供 run-dir 时保留规范化子包至最终 finalize（pending_finalize）；独立调用只清理自己的完整子包。待确认则 retained_recovery。任何清理错误单独报告。按[浏览器接口](wechat-interface.md)核对现有草稿，不能换一个标识盲目再发。创建草稿不等于公开发布。

## 模拟验收

追加 `--dry-run` 可检查完整临时交付包和发布渲染，不写归档、不写发布状态、不连接公众号。`--fixture` 仅允许与 `--dry-run` 同用，响应始终标记为模拟，不将测试草稿ID当真实结果。

单元测试用临时文章、合成测试图片、临时归档和注入的发布回执验证成功、失败、超时及恢复路径，不进入真实Obsidian目录。

内部首次交付握手使用一次性attempt_id：Python预写request、attempt和回执；桥接核对operation、命令、主题、截止时间，更新稿还核对草稿ID、更新模式及旧稿指纹。已有execution、过期或不匹配的预写材料不能绕过历史待确认保护。这里的旧稿指纹不代表已独立绑定即将写入的完整文章包；用户日常无需填写此参数。

旧恢复包中的经验采用字段与 sidecar 可忽略读取，不重新生成采用文件，不改变原有日期、layout与operation_id；`--adoption-record` 已移除。
