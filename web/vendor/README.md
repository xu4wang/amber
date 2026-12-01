# 前端依赖（本地副本）

网站不从外部 CDN 加载任何脚本。以下文件原样取自 npm 包（jsdelivr 与 unpkg 两处下载，sha256 一致）：

| 文件 | 包 | 许可证 |
|---|---|---|
| marked.min.js | marked@12.0.2 | MIT |
| purify.min.js | dompurify@3.1.6 | Apache-2.0 / MPL-2.0 |
| vega.min.js | vega@5.30.0 | BSD-3-Clause |
| vega-lite.min.js | vega-lite@5.21.0 | BSD-3-Clause |
| vega-embed.min.js | vega-embed@6.26.0 | BSD-3-Clause |
| echarts.min.js | echarts@5.5.1 | Apache-2.0 |
| highlight.min.js | @highlightjs/cdn-assets@11.10.0（含 Python 语法） | BSD-3-Clause |

升级时同样从两个来源下载并比对哈希。
