---
title: "Cocos 引入 GPU Driven 问题解决"
date: 2026-12-22T11:50:00+08:00
draft: false
tags: ["Cocos", "GPU Driven", "WebGPU", "RenderGraph"]
---

## 背景

现在需要实现一个草地 Demo，有 20w 个草地，传统的在 CPU 处理 object 可见性然后再进行 indirect draw，性能会受到严重的 CPU 限制，因此需要引入 compute shader 把 object buffer 数据在 GPU 中进行剔除操作等处理，这样不仅减少了 CPU 压力，充分利用了 GPU 的算力，让数据充分在 GPU 内部流动，减少了 CPU 和 GPU 的交互，在 Web 平台是一个可观的收益。

## 现状

但是这需要我们直接获取到场景数据的 Buffer，将其传入 RenderGraph 中，由 RenderGraph 统一管理，并且交给自定义的 compute pass 进行处理。现在的 Cocos 做不到这一点，现在的流程是 executor 会根据资源图的依赖情况来剔除无效 Pass，然后要让 20w 草地的剔除与绘制完全留在 GPU 内完成，需要以下 4 个资源在 `ComputePass` 和 `RasterPass` 之间的流转：

| 资源                        | 写入方                        | 读取方                                           |
| --------------------------- | ----------------------------- | ------------------------------------------------ |
| `PlantInput`（全量实例）    | CPU 初始化                    | `ComputePass`（Storage 只读）                    |
| `PlantOutput`（可见实例）   | `ComputePass`（Storage 写入） | `RasterPass`（作为 `InputAssembler` 顶点流读取） |
| `DrawCommand`（间接参数）   | `ComputePass`（Storage 写入） | `RasterPass`（作为 `IndirectBuffer` 读取）       |
| `MeadowDepth`（上一帧深度） | 上一帧 `RasterPass`           | `ComputePass`（非比较采样读取）                  |

这些 Buffer 数据必须要在 RenderGraph/ResourceGraph 中被统一感知处理，才能正确完成依赖追踪、同步拆分与资源管理。现在 Cocos 的 custom Pipeline 存在下面的断层：

**1. 外部 Buffer 无法被 `ResourceGraph` 管理，Pass 剔除环节出错**

`addBuffer()` / `addStorageBuffer()` 仅用于引擎内部分配匿名缓冲，不暴露 `gfx.Buffer` 给业务侧去上传 `PlantInput` 或挂载 `PlantOutput` 到网格的 `InputAssembler`；业务只能通过 `pass.setBuffer()` 绕过图直接绑定外部缓冲。但是有个严重问题，由于 `setBuffer()` 的**绑定关系没有进入图的资源依赖**，编译器分析 `ComputePass` 时只能看到它读取了深度纹理，却看不到 `PlantOutput`、`DrawCommand` 被后续 `RasterPass` 消费，导致计算任务被误判为无输出而直接剔除。

**2. 图节点缺少 `IndirectDraw` 抽象，间接命令脱离图调度**

现有 `Queue` 下只有面向传统 CPU 绘制队列的 `addScene`、`addBlit` 等节点，没有原生的 `IndirectDraw` 节点来在建图阶段显式声明“当前 `RenderPass` 读取图中的某份缓冲作为间接绘制命令”。这会引入 2 个问题：

- 如果把 `DrawCommand` 交由管线作为瞬态缓冲管理，图编译器无法依据下游消费关系反向保活上游的 `ComputePass` 或数据上传 Pass，也无法在创建缓冲时自动推导 WebGPU 所需的 `GPUBufferUsage.INDIRECT` 标志。
- WebGPU 后端的命令录制与设备初始化缺少完整的 `drawIndexedIndirect` / `drawIndirect` 路径，以及 WebGPU 可选特性 [`indirect-first-instance`](https://www.w3.org/TR/webgpu/#indirect-first-instance)（允许间接绘制命令携带非零 `firstInstance`）的按需申请。

**3. 静态编译与场景裁剪时序倒挂，Pass 合并与 WebGPU Usage Scope 规则冲突**

为了降低 GPU 切换 RenderPass 与写回 VRAM 的带宽开销，RenderGraph compile 阶段会做 2 项优化：将连续写入同一组附件、且后序使用 `LoadOp.LOAD` 的相邻光栅 Pass 合并进同一个 `GPURenderPassEncoder`；同时计算每份瞬态资源首次与最后一次使用的步骤区间，用于显存别名复用，并在附件最后一次使用结束时将 `storeOp` 优化为 `'discard'`（跳过无意义的写回）。

同时 WebGPU 规范要求每个 `GPURenderPassEncoder` 对应单一的资源使用作用域（usage scope）。在同一作用域内，整块物理 `GPUBuffer` 不能同时用于可写 Storage 与只读 Storage / Uniform / 顶点（`VERTEX`）/ 索引（`INDEX`）/ 间接命令（`INDIRECT`）输入。

这在上面 2 个约束下引入了问题，现在的渲染管线先进行整图的静态编译：死 Pass 剔除 → RenderPass 合并 → 瞬态资源生命周期确定，再在执行前进行场景视锥裁剪（`SceneCulling`）与最终绑定解析。但是在编译阶段有 2 个决定真实 GPU 资源访问的条件没有确定：

- 当前相机视锥内实际可见哪些模型（即 `addScene()` 最终是否会用到挂在 `InputAssembler` 上的 `PlantOutput` 或 `DrawCommand`）；
- 经过全局、Pass、Queue 多级作用域覆盖后，`setBuffer()` 最终生效的是哪块物理 `GPUBuffer`。

在真实访问未知时过早敲定 Pass 合并与资源生命周期，会产生两难问题：若漏检冲突而强行合并，会直接违反 WebGPU usage scope 规范导致提交失败；若在执行阶段事后强行拆分 Pass，又会与此前定案的瞬态附件生命周期矛盾（前序 Pass 仍按“最后一次使用”执行 `storeOp: 'discard'`，导致后序 Pass `load` 时丢失渲染结果）。

## 解决

核心要点在于**补齐外部资源 Buffer 的注册**，从而让业务持有的 `gfx.Buffer` 以 `EXTERNAL` 身份进入 `ResourceGraph`，补齐与纹理（`addExternalTexture`）对称的资源管理能力；其次是**新增原生 `IndirectDraw` 图节点**，让 `RenderPass` 消费间接命令缓冲的行为成为图内一等公民，纳入依赖与 `usage` 推导；最后**将单段编译调整为两段式编译**：把场景裁剪与真实绑定解析放到 Pass 合并与生命周期定案之前，让传统 CPU 绘制与 GPU Driven 路径共用同一套依赖、冲突与生命周期规则。

`PlantOutput` 需要作为实例顶点流挂载到 `InputAssembler.vertexBuffers` 上，而 `InputAssembler` 必须持有真实 `gfx.Buffer` 对象，无法使用只提供字符串名、执行期延迟分配的内部 `addBuffer()`；因此它只能由业务侧创建，再通过 `addExternalBuffer()` 注册进 `ResourceGraph`，使 `ComputePass` 的 Storage 写入与 `InputAssembler` 的顶点流读取能通过同一物理 `GPUBuffer` 身份建立依赖与冲突检测。

这样最后形成完整的五步渲染调度：**先按图依赖裁掉死 Pass → 再做场景裁剪并收集本帧实际用到的缓冲和绑定 → 统一检查冲突并定好 Pass 合并与资源区间 → 分配物理资源并把所有 `writeBuffer` 上传做完 → 最后进 `CommandEncoder` 纯只读录制。**

## 后续 GFX 重构思考

现在的 Cocos 问题是：`Mesh / Material / Texture2D` 等上层对象直接通过 `gfx.Device.createBuffer() / createTexture()` 创建缓冲与纹理，再交给 `gfx.InputAssembler` 和 `gfx.DescriptorSet` 持有。当前 GFX 实现中，`gfx.Buffer / gfx.Texture` 一创建就与底层物理显存（`GPUBuffer / GPUTexture`）一对一强绑定，`Buffer.resize()` 会直接销毁重建底层对象。这迫使 `RenderGraph` 同时维护“内部延迟分配资源”与“外部物理对象”两套模型，并在调度后额外核对外部缓冲对应的底层 `GPUBuffer` 及范围是否发生了变化。

后续重构思考：GFX 层的资源身份 handle 等应该与底层 GPU memory 分配解耦，上层对象应该只是持有稳定的逻辑上的 handle，底层 `GPUBuffer / GPUTexture` 的池化、扩容迁移与显存别名复用由统一资源管理器完成并对上层透明，让渲染图能够用同一套机制管理全部 GPU 缓冲与纹理。
