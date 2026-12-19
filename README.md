# Ming 的图形笔记

[访问博客](https://vanitynie.github.io/blog/) · [文章归档](https://vanitynie.github.io/blog/archives/) · [订阅 RSS](https://vanitynie.github.io/blog/rss.xml)

记录实时渲染、GPU 架构与图形 API 的工程问题。文章附有 WebGPU 像素回读、Uniform 上传区间计算和行波曲面实验。

## 发布一篇文章

在 [src/content/posts](src/content/posts) 下创建 Markdown 文件。文件名使用英文小写字母、数字和连字符，例如 `frame-timing.md`。文件名决定永久网址，发布后请保留原名。

```markdown
---
title: "怎样测量一帧的 CPU 时间？"
description: "用一次帧时间采集解释等待时间和执行时间的区别。"
date: 2026-12-19
tags: [性能分析, RHI]
---

交代问题、测试环境和读者可以验证的现象。

## 如何复现

写出操作步骤和判定依据。

## 如何解释结果

说明观测结果、推导过程和适用条件。
```

日期填写实际发布日期。同一天的文章可以填写 `order`，数值较大的显示在前面。二级标题自动进入目录。使用带语言标记的代码块可以启用语法高亮。

将文章提交到 `main` 后，GitHub Actions 自动构建页面、运行测试并发布。首页展示最近六篇，归档、搜索、RSS 和 Sitemap 会一起更新。通过 GitHub 网页新建 Markdown 文件也能发布。

设置 `draft: true` 可以从站点和索引中隐藏文章。仓库是公开的，所有提交的源文件都可以被访问。私人草稿请保存在仓库外。

## 本地开发

使用 Node.js 24 和 npm，在项目根目录运行以下命令。

```powershell
npm ci
npm run dev
```

打开终端显示的本地地址，路径为 `/blog/`。文章中的图片可以放在 `public/images/` 下，在 Markdown 中使用 `/blog/images/example.webp` 形式的路径。

## 验证与发布

```powershell
npm test
npm run build
npx playwright install --only-shell chromium
npm run test:site
```

单元测试检查上传成本计算和波形投影。浏览器测试检查不同屏幕宽度、站内链接、RSS、Sitemap、标签筛选、搜索、主题切换和交互实验。WebGPU 回读需要可用的 GPUAdapter，无法获取时测试会单独报告跳过原因。

Pull Request 会触发构建和测试。只有 `main` 的成功构建可以发布。访问 [Publish blog](https://github.com/VanityNie/blog/actions/workflows/pages.yml) 查看每次构建结果。需要在离线环境中获取 Git 历史时，可以手动运行 [Offline source](https://github.com/VanityNie/blog/actions/workflows/source.yml) 并下载 `blog-source`。

## 项目结构

| 位置 | 用途 |
| --- | --- |
| `src/content/posts/` | Markdown 文章 |
| `src/content.config.ts` | 文章字段和校验规则 |
| `src/components/` | 搜索、文章列表、交互实验和曲面 |
| `src/lib/` | 文章查询、上传计算和网格数学 |
| `src/pages/` | 页面、RSS 和搜索索引 |
| `src/layouts/Page.astro` | 全站导航、主题和页面元数据 |
| `src/styles/` | 全站样式和阅读样式 |
| `astro.config.mjs` | 站点域名、路径和代码高亮 |
