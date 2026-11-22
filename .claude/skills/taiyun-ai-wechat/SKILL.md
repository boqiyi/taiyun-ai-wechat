---
name: taiyun-ai-wechat
description: 手动调用苔云AI公众号研究、写作、审稿与草稿交付；唯一主规则在仓库根目录SKILL.md。
disable-model-invocation: true
---

# 苔云AI公众号写作入口

仅在用户明确调用 `/taiyun-ai-wechat` 时运行；不根据话题自行启动。

从本文件目录向上三级读取仓库根目录的 `SKILL.md`，完整遵守其中的执行顺序与边界。所有相对路径以该主文件所在目录为基准。本入口不另建流程、复制接口或覆盖主规则。
