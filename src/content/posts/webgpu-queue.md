---
title: 两次 draw，为什么两个三角形都变绿了？
description: 在两次 draw 之间调用 writeBuffer，同一段 uniform 数据会保留哪种颜色？通过两个三角形和一次像素回读，检查录制、提交和执行的顺序。
date: 2026-12-19
tags: [WebGPU, RHI]
order: 3
---

准备六个顶点。前三个组成左边的三角形，后三个组成右边的三角形。两个三角形互不遮挡，关闭颜色混合，让 fragment shader 直接输出 uniform 中的颜色。

```wgsl
@group(0) @binding(0) var<uniform> color: vec4f;

@fragment
fn fragmentMain() -> @location(0) vec4f {
  return color;
}
```

第一次绘制前写入红色，第二次绘制前写入绿色。按这个顺序调用 API，左边的三角形为什么也会变绿？

## 录制时保存了什么

下面的片段中，`pass` 已经绑定 pipeline 和顶点缓冲区。`colors` 具有 `UNIFORM | COPY_DST` 用途。`group` 引用其中的 16 字节，允许在绑定时通过 dynamic offset 指定读取位置。

```js
const red = new Float32Array([1, 0, 0, 1])
const green = new Float32Array([0, 1, 0, 1])
const queue = device.queue

pass.setBindGroup(0, group, [0])
queue.writeBuffer(colors, 0, red)
pass.draw(3, 1, 0)
queue.writeBuffer(colors, 0, green)
pass.draw(3, 1, 3)
pass.end()
queue.submit([encoder.finish()])
```

暂时遮住所有以 `pass` 开头的代码，只看 `queue` 收到的三次调用。第一次写入红色，第二次在原位置写入绿色，第三次才提交包含两次绘制的命令。

`draw()` 记录了当时的绑定状态。两个命令都引用 `colors` 的同一段空间，录制时没有另行保存这 16 字节的颜色值。**两次绘制读取这段空间时，里面已经是绿色。**

这里还有一次容易忽略的复制。`writeBuffer()` 调用时会复制传入的源数据，所以调用返回后可以修改原来的 `Float32Array`。源数组能够复用，与 GPU 上的同一段空间能否同时保存两种颜色，是两个问题。

## 让两种颜色同时存在

给每种颜色分配独立区间。创建 `GPUBindGroupLayout` 时，指定 `buffer: { type: 'uniform', hasDynamicOffset: true }`。让 pipeline 使用该布局，创建 `GPUBindGroup` 时将资源写为 `{ buffer: colors, offset: 0, size: 16 }`，让每次绑定只覆盖一种颜色。

```js
const alignment = device.limits.minUniformBufferOffsetAlignment
const stride = Math.ceil(red.byteLength / alignment) * alignment

pass.setBindGroup(0, group, [0])
queue.writeBuffer(colors, 0, red)
pass.draw(3, 1, 0)
queue.writeBuffer(colors, stride, green)
pass.setBindGroup(0, group, [stride])
pass.draw(3, 1, 3)
pass.end()
queue.submit([encoder.finish()])
```

假设设备报告 `alignment = 256`，左边读取 `[0, 16)`，右边读取 `[256, 272)`。创建 `colors` 时至少需要 272 字节。

两次写入合计传输 32 字节。如果改成一次连续上传，从第一个字节直到第二种颜色的末尾，就要传输 272 字节，其中有 240 字节仅用于填充。减少一次 API 调用需要多传输多少数据，可以从这里直接算出。耗时是否减少，还需要在目标设备上测量。

## 下一帧需要等待吗

沿用同一个 `GPUQueue`，上一帧调用 `submit()` 之后，下一帧就可以通过 `writeBuffer()` 更新同一段空间。即使 CPU 此时还没有收到完成通知，队列顺序也保证上一帧的绘制读取更新前的数据。

`queue.onSubmittedWorkDone()` 返回的 Promise 在调用时已经进入队列的工作全部完成后兑现。应用可以利用它限制排队的帧数。

如果在最初两次 `draw()` 之间加上 `await queue.onSubmittedWorkDone()`，会看到什么？第一次绘制仍然留在尚未提交的 encoder 里。等待完成后，第二次写入依然早于包含两次绘制的 `submit()`，因此两个三角形依然都会显示绿色。

> 规范依据见 W3C WebGPU 的 §3.4.1 Timelines、§17 Render Passes 中的 `draw()` 和 §19.2 GPUQueue 中的 `writeBuffer()`、`submit()`、`onSubmittedWorkDone()`。
