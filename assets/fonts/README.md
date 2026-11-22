# 封面字体

本目录保存封面合成使用的真实字体文件。`manifest.json` 记录每份文件的来源、版本与 SHA-256；同目录的 `LICENSE-*.txt` 保留对应 SIL Open Font License 1.1 文本。字体名称和版本已从文件元数据核对。

`LXGWMarkerGothic-Regular.ttf` 取自 [霞鹜漫黑官方 v1.003 发行包](https://github.com/lxgw/LxgwMarkerGothic/releases/tag/v1.003) 的 `fonts/ttf/`，同包 `OFL.txt` 原样保存为 `LICENSE-LXGWMarkerGothic.txt`。字体元数据标注 `Version 1.003`、OFL 1.1；本次封面文案中的「点、头、拦、毫、秒、验、收」等字均有字形。它适合少量重点字，不应成为每张封面的统一字体。

`NotoSansSC-Bold.otf` 是从本机 Windows 字体目录复制的原文件，文件内部标明 OFL 1.1；它不应被描述为本次从 GitHub 官方发行包下载。官方 Noto CJK 项目的许可证文本保存在 `LICENSE-NotoSans.txt`。

封面工作流应通过项目相对路径 `assets/fonts/...` 引用字体，不依赖系统预装字体。修改排版时，先验证目标字体实际加载，再渲染图片和检查小尺寸缩略图。
