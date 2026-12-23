---
title: "Cocos WebGPUPipeline 一帧画面的生命周期"
date: 2026-12-23T12:24:00+08:00
draft: false
tags: ["Cocos", "WebGPU", "RenderGraph", "GPU Driven"]
ShowToc: true
---

## 引言

WebGPU 提供给开发者对 GPU 更深入的控制能力，可以深入控制命令的提交组织以及 GPU 资源的管理；而传统的图形 API（例如 WebGL 等）依赖全局状态机，驱动不得不在 Draw 阶段反复校验状态、猜测资源同步，且缺乏现代 GPU 的显式控制能力。同时 WebGPU 进一步开放了 Compute、Indirect Draw 等现代 GPU 能力。因此为了更好地使用 WebGPU，我们设计了新的 `WebGPUPipeline` 来替代原有的 `WebPipeline`。

## 架构

`WebGPUPipeline` 参考现代 RenderGraph 概念，将单帧渲染拆分为 **声明构建、静态裁剪、可见性收集、调度准备、只读编码提交** 5 个顺序阶段。所有 GPU 决策与提交集中在 `WebGPUExecutor.execute()` 内线性完成，核心在于两段式编译：**先裁剪，再合并**。

- **Stage 1（Build）**：只在 CPU 侧构建 `RenderGraph` / `ResourceGraph` 逻辑图，零 GPU 调用。也就是用户的自定义管线调用阶段，会进行 `addPass` 或 `addBuffer` 等操作，将数据写入 Graph 中完成逻辑图构建，收集所有需要的逻辑数据。
- **Stage 2（Liveness）**：在场景剔除之前，从所有不可丢弃的“出口资源”反向扫描——包括最终上屏的 **Swapchain**、需要跨帧保留数据的 **Persistent** 资源（如 TAA 历史帧、上一帧深度），以及由管线外部持有、写入具有外部副作用的 **External** 资源（如业务 `RenderTexture`、外部导入的 Compute 缓冲）。凡是无法追溯到这些出口的瞬态 Pass 子树会被提前剪除，避免后续无效的场景剔除和显存分配。
- **Stage 3（Culling & Access Collection）**：因为在 Stage 1 阶段，Pass 里只有一个抽象的“draw scene”节点，所以完成视锥与光源剔除之后，才能拿到每个 Pass 实际可见的 Draw、Indirect 与外部资源引用；随后把 Graph 内部的逻辑资源和可见 Draw 引用的外部 `GPUBuffer`（VB / IB / Indirect）统一映射为 Resource Key，汇总出精确的 `Read / Write / Attachment` 访问清单，作为后续 Usage Scope 校验与 Pass Merge 的输入。
- **Stage 4（Schedule & Prepare）**：在 Stage 3 我们已经获取到了所有 Pass 的读写依赖关系清单，例如 **Raster Pass**：`Read = [可见实例 Buffer, Indirect Buffer, ShadowMap]`，`Attachment = [SceneColor, SceneDepth]`。基于此可以得到当前 Frame 内所有 Pass 的执行计划（Pass 读写 Hazard 校验、相邻无冲突 `RasterPass` 合并、资源使用区间统计），再据此完成 Transient 显存复用（Aliasing）、`GPURenderPassDescriptor` 构建（临时资源末次使用设 `discard`）、`GPUBindGroup` 组装，以及全部 `queue.writeBuffer()` 数据上传。
- **Stage 5（Read-Only Encode & Submit）**：进入 `GPUCommandEncoder` 后严格保持 Read-Only（禁止再触发 `writeBuffer` 或改动执行计划），按 Stage 4 结果依次录制跨帧缓冲迁移、Render/Compute Pass 与 Copy/Resolve 命令，整帧合并为单次 `device.queue.submit()`；提交后再销毁被迁移替换的旧显存（避免 `submit()` 时引用已销毁资源触发校验失败），并按滞回策略清理长期闲置的冷池资源。

新的 `WebGPUPipeline` 围绕现代图形 API 的显式控制理念，在 **Pass 合并与冲突校验**、**显存池化复用与跨帧迁移**、**PSO / BindGroup 缓存与绘制录制** 以及 **GPU-Driven** 等方面进行了系统性优化：

![Cocos WebGPUPipeline 整体架构](/blog/images/webgpu-pipeline/architecture.svg)

## 核心设计与优化

### 资源读写追踪与 Pass 合并

我们的引擎中，存在两套资源引用体系：RDG 逻辑图按资源名调度 Pass 间的 RT 和 Buffer（含各类 FormatView / SubresourceView），而场景与资产系统（Scene / Mesh / Material）里的模型 `InputAssembler`（`VB / IB / Indirect`）以及材质参数（`setBuffer` / `setTexture`）则直接持有底层 `gfx.Buffer` / `gfx.Texture` 的物理对象引用。

会存在这样的情况：当两套体系引用到同一块 GPU Memory 时，如果只比对图内资源名、不做统一追踪，调度器会漏检跨路径的读写依赖，把本应拆开的相邻 `RasterPass` 错误合并进同一个 `GPURenderPassEncoder`——导致同一 Pass 内对同一块显存既读又写，直接触发 WebGPU Usage Scope 的 Validation Error。比如说在草地渲染中，第一个 Pass 负责计算草的可见性并写入数量到 `buf` 中（`writer.addStorageBuffer('output', AccessType.WRITE, 'output')`），第二个 Pass 负责将草画到 Color Attachment 上，但第二个 Pass 是通过 `model.subModels[0].inputAssembler.indirectBuffer` 直接拿了一块名为 `input` 的底层对象。如果只看图内名字，调度器发现两个 Pass 没有同名资源冲突，又都以 `LoadOp.LOAD` / `StoreOp.STORE` 写同一个 Color Attachment，就会把它们 Merge 进同一个 `GPURenderPassEncoder`，导致同一 Pass 内对 `buf` 既做 storage write 又做 indirect read，触发 Validation Error。

因此需要建立统一的**资源读写追踪**：把图内资源名和外部对象引用都还原到同一个底层标识，再统一查读写冲突。在 Stage 3 收集访问信息时，引擎会把两类来源压进同一套整数 Key 空间，并登记到每个 Pass 的 `Read / Write / Attachment` 集合中：

> - **图内未实体化资源**：追溯到根资源节点，映射为非负整数 `Root ID >= 0`；
> - **已存在的物理对象**：无论来自图内导入还是外部直接绑定，统一按底层 `GPUBuffer` / `GPUTexture` 的 UID 映射为负数 `-1 - uid`。

拿到统一访问集合后，Stage 4 按 WebGPU 规范执行分粒度 Hazard 校验：

| 资源类型 | 冲突校验粒度 | 典型放行 / 拦截规则 |
| :--- | :--- | :--- |
| **`GPUBuffer`** | 全 Buffer 粒度 | 同 Pass 内只要存在可写（RW Storage）访问，就禁止同时作为只读（RO Storage / VB / IB / Indirect）或被多个写槽写入 |
| **`GPUTexture`** | 子资源粒度 `(mip, layer, plane)` | 同根纹理既当 Attachment 又被采样时，子资源区间不相交（如 Bloom / Hi-Z 采样 mip 0 同时写入 mip 1）合法放行，相交则拦截 |

![统一资源读写追踪与 Pass 合并冲突校验](/blog/images/webgpu-pipeline/resource-key-hazard.png)

> [!TIP]
> **录制命令前复验物理 Buffer 身份**：完成 Pass 合并与 Hazard 校验之后，后续材质的 `pass.update()` 仍可能重建外部 `gfx.Buffer` 底层的 `GPUBuffer`。因此在进入 Stage 5 录制 GPU 命令前会再复核一次底层 Buffer 引用，防止“校验时查的是旧 Buffer、录制时绑的却是新 Buffer”导致冲突漏检。

有了精准的读写追踪之后，相邻 `RasterPass` 就能安全地自动合并进同一个原生 `GPURenderPassEncoder`，省掉重复的 Attachment Store / Load 带宽开销（移动端 Tile-Based GPU 收益尤其明显）。合并需同时满足两个条件：

1. **结构兼容**：相邻 Pass 的 Attachment、Viewport、MSAA 采样数一致，前一个 `storeOp === STORE` 且后一个 `loadOp === LOAD`（中途清屏不能合），且不含 Subpass；
2. **访问无冲突**：与当前合并组累计的访问集合不存在跨 Pass 的读写冲突。

满足条件后，前一个 Pass 去掉 `NEED_END`、后一个去掉 `NEED_BEGIN`，进入 Stage 5 录制时便会自动共享同一个 `GPURenderPassEncoder`。

### 显存管理（Transient 池化 & Persistent 迁移）

一帧渲染里会产生大量只在单帧内流转的中间资源——比如 G-Buffer、阴影临时 RT、Bloom 降采样链或临时 Compute Buffer。如果每个资源名都各自常驻一块显存，峰值显存会随着 Pass 数量线性膨胀；而反过来，如果每帧用完就 `destroy()`、下一帧再 `createTexture()`，又会造成严重的显存分配抖动。在 `WebGPUPipeline` 里，资源按生命周期拆成 **Transient（帧内瞬态）** 和 **Persistent（跨帧持久）** 两套策略，统一由 `WebGPUResourceTable` 管理。

#### 1. Transient 池化与区间复用（Aliasing）

Stage 4 在完成 Pass 合并后，已经算出了每个资源在整帧执行步骤里的活跃区间 `[firstUse, lastUse]`。拿到区间后，资源池就能做**生命周期不重叠的显存复用（Aliasing）**：举个简单的例子，Pass 1~2 用完的阴影或中间 RT，在 Pass 3 之后就不再被读取了，如果 Pass 4~5 需要一张同尺寸、同格式的临时 RT，资源池就会把同一块底层 `GPUTexture` 直接租给它，而不用再向 GPU 新申请一块显存。

为了让复用率更高，资源池在分配时还做了两处工程细节：

- **Buffer 按 2 的幂次分桶（Power-of-Two Bucketing）**：临时 `GPUBuffer` 的大小会向上取整到 2 的幂次，避免尺寸差几个字节就无法命中池子里的空闲 Buffer。
- **优先命中上一帧的同一物理对象**：分配时会优先检查上一帧分给同一个资源名的那块物理显存是否空闲；如果还能继续给它用，底层 UID 就不变，下游的 `GPUBindGroup` 缓存也能直接命中，不用重建。

到了帧末清理阶段（`endFrameSweep`），资源池采用**滞回保护（Hysteresis）**来回收长期闲置的冷池资源，而不是一空闲就立刻销毁，具体策略如下：

| 空闲帧数（`age`） | 处理策略 | 目的 |
| :--- | :--- | :--- |
| `age <= protectFrames` | 严格保留，不参与淘汰 | 防止窗口缩放或偶发特效 Pass 开关导致显存反复创建/销毁抖动 |
| `protectFrames < age <= maxIdleFrames` | 仅在冷池总条目或总字节数超预算时，按最久未用优先淘汰 | 控制常驻空闲显存上限 |
| `age > maxIdleFrames` | 直接淘汰销毁 | 及时释放长期不再使用的显存 |

每次资源被淘汰时，资源表都会通过 `onResourceEvict(uid)` 通知 BindGroup 缓存同步失效，避免悬空引用。

#### 2. Persistent 跨帧资源与无损迁移

与 Transient 相反，像 TAA 历史帧、上一帧深度、或跨帧累积的 Storage Buffer 这类 **Persistent 资源**，里面的数据必须跨帧保留，不能被其他 Pass 复用覆盖。

但 WebGPU 里的 `GPUBuffer` 和 `GPUTexture` 一旦创建，尺寸和 `usage` 就不可更改。实际业务里经常会碰到持久 Buffer 动态扩容，或者某一帧突然给已有资源新增了一个 `usage` 标志（比如原本只做 Storage 写入，这帧新增了顶点/间接读取）。如果直接销毁重建，上一帧留下的历史数据就全丢了。

因此 `WebGPUResourceTable` 在创建所有 Persistent 资源时，都会默认补上 `COPY_SRC | COPY_DST` 标志，并在尺寸或 `usage` 变化时走一套**无损迁移流程**：

1. **合并 Usage 创建新对象**：将新旧 `usage` 取并集（`old | new`，纹理同时合并 `viewFormats`）创建新资源，避免后续帧在不同 `usage` 间来回切换触发反复重建；同时驱逐旧对象在 BindGroup 缓存里的记录。
2. **录制期先搬数据**：将迁移任务挂入待迁移队列；等 Stage 5 创建 `GPUCommandEncoder` 后，最先录制 `copyBufferToBuffer`（拷贝 `min(oldSize, newSize)` 字节）或 `copyTextureToTexture`，把旧数据原样搬到新显存里。
3. **提交后再销毁旧显存**：直到整帧 `device.queue.submit()` 完成后，才真正调用旧资源的 `destroy()`。

![WebGPUResourceTable 瞬态池化复用与跨帧无损迁移](/blog/images/webgpu-pipeline/transient-aliasing-lifecycle.png)

### 绘制录制、绑定与 PSO 缓存

之前旧的 `WebPipeline` 有一个严重损耗：每次状态 dirty 之后，都会把 Pipeline、全部 BindGroup 和顶点缓冲打包进闭包队列整套重绑，而且每个物体的 Local UBO 都是零散调用 `writeBuffer` 上传的。在新的 `WebGPUPipeline` 里，录制与缓存拆成了三块协同工作：`WebGPUDrawRecorder`（状态去重录制）、`WebGPUPassBindingTable` + `WebGPULocalUniformPool`（按频率分层绑定与 UBO 合批），以及 `WebGPUPipelineCache`（PSO 缓存与顶点布局兜底）。

#### 1. 按频率分层绑定与 Local UBO 合批

WebGPU 的 `GPUBindGroup` 是不可变对象，最好的用法是把更新频率不同的资源拆开，避免高频数据变动拖累低频绑定重建。录制层按 Cocos 的 4 级频率组织 BindGroup：

| Set 槽位 | 对应频率 | 典型内容 | 缓存与更新方式 |
| :--- | :--- | :--- | :--- |
| **Set 0** | `PER_PASS` | 相机、全局光照、ShadowMap、Pass 级输入纹理 | 由 `WebGPUPassBindingTable` 按 Pass 缓存 |
| **Set 1** | `PER_BATCH` | 材质 Uniform 与贴图 | 按材质实例复用 |
| **Set 2** | `PER_INSTANCE` | 每个模型的世界矩阵等 Local UBO | 由 `WebGPULocalUniformPool` 统一池化 + Dynamic Offset 切换 |
| **Set 3** | `PER_PHASE` | RenderQueue / Phase 级专用资源 | 由 `WebGPUPassBindingTable` 按 Phase 缓存，仅切换 Phase 时重绑 |

最为核心的是 Local UBO 的处理：之前的做法是每个模型各自持有一块小 UBO，每帧各自调一次 `writeBuffer`。在 `WebGPUPipeline` 中，所有可见模型的 Local 数据都会汇入 `WebGPULocalUniformPool` 维护的一块连续大 `GPUBuffer`（每个槽位按设备 `minUniformBufferOffsetAlignment`，至少 256B 对齐），并用位图（`_dirtyBits`）标记哪些模型本帧真正变脏了。到了 Stage 4 末尾 `flush()` 时，会把相邻的脏槽位合并成极少数几次连续 `queue.writeBuffer()` 一次性写完；进入 Stage 5 录制时，不同模型只需要通过 **Dynamic Offset** 切偏移，不用反复换 BindGroup，也不再有任何零散上传。

同时，`WebGPUDrawRecorder` 在单个 `GPURenderPassEncoder` 内会记住当前已绑定的 `GPURenderPipeline`、各槽位 `GPUBindGroup`（含动态偏移）、VertexBuffer 和 IndexBuffer——只有真正发生变化时才下发 WebGPU API 调用，省掉大量冗余绑定。简单来说就是通过在实例上维护一套 **Pass 级影子状态（Shadow State）** 实现绑定去重：每次下发 API 前先与上一次记录的状态比对，命中则直接 `return` / `continue`，未命中才调用 WebGPU Encoder 并更新缓存。

#### 2. PSO 缓存与 WebGPU 严格校验兜底

WebGPU 要求 `GPURenderPipeline` 必须与当前 RenderPass 的渲染目标格式（Color 格式、Depth/Stencil 格式、MSAA 采样数）以及顶点流布局严格匹配。`WebGPUPipelineCache` 将这些信息组合成 `targetSignature`，连同材质状态和顶点布局一起作为 Key 缓存编译好的 `GPURenderPipeline`，并在帧末定期清理长期未命中的冷门 PSO（默认 300 帧），防止场景切换后管线缓存无限膨胀。此外，相比 WebGL 的“宽松容忍”，WebGPU 对缺失绑定和缺失顶点属性的校验非常严格，这里专门做了工程兜底：

- **缺失顶点属性映射全零默认槽位**：实际项目里经常出现 Shader 声明了某个属性（比如 `a_color` 或 `a_texCoord1`），但某个 Mesh 的顶点流里根本没带。WebGL 随便给个默认值就能过，而 WebGPU 如果强行回退去借用其他业务顶点流的 `offset = 0`，要么格式不匹配直接报 Validation Error，要么读到错乱的坐标数据。`WebGPUPipelineCache` 的做法是在所有业务顶点流之后额外分配一个共享的 `arrayStride: 0` 全零默认槽位，把缺失属性统一指过去（单分量 `float32 / uint32 / sint32`、`offset = 0`）。

![分层 BindGroup 绑定与 Local UBO 合批上传](/blog/images/webgpu-pipeline/bindgroup-local-ubo-pool.png)

### GPU-Driven 路径初步

面对大面积草地、植被或海量重复静态物件这类高实例数场景，传统 CPU 视锥剔除加逐物体提交 DrawCall 很容易打满 JS 主线程。旧的 `WebPipeline` 属于 `PipelineType.BASIC`，压根没有实现 `addDrawIndirect`，这类逻辑只能绕路或在 CPU 侧硬扛。

新的 `WebGPUPipeline` 依托 WebGPU 原生的 Compute Shader 与 `drawIndirect` / `drawIndexedIndirect`，打通了 **Compute → Raster** 的基础数据流。以大面积草地渲染为例：

1. **Compute 剔除阶段**：把全量草地实例数据作为只读 Storage Buffer（如 `PlantInput`）输入 `ComputePass`，在 GPU 内完成视锥或 Hi-Z 遮挡剔除，把通过剔除的可见实例写入 `PlantOutput`，同时把最终绘制参数（`indexCount`、`instanceCount` 等）写入 `DrawCommand`。
2. **跨 Pass 资源衔接**：`PlantOutput` 和 `DrawCommand` 通过 `addExternalBuffer` 以 `EXTERNAL` 方式接入 `ResourceGraph`。因为属于外部持久资源，Stage 2 裁剪不会把写入它们的 `ComputePass` 误剪掉；Stage 3 的统一读写追踪也会自动登记它们的物理身份并在录制前复验。
3. **Raster 间接绘制阶段**：在阴影或主场景的 `RasterPass` 中，只需将 `PlantOutput` 挂进草地模型的实例顶点流（如 `IA.vertexBuffers[1]`），通过 `addDrawIndirect` 指定图内命名的 `DrawCommand` 缓冲，录制期便会直接下发原生 `drawIndexedIndirect`（按设备能力可选启用 `indirect-first-instance` 特性），全程不需要 CPU 回读剔除结果。
