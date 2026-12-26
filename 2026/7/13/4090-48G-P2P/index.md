---
title: 给 48G 魔改 4090 解锁 PCIe P2P：动态 BAR1 映射的实现
tags:
  - GPU
  - NVIDIA
  - infra
  - Agent
cover_icons:
  - lucide:gpu
  - lucide:arrow-left-right
  - lucide:memory-stick
cover_icon_style: bleed
header-includes: |
  \usepackage{amssymb}
  \usetikzlibrary{positioning, shapes.geometric, arrows.meta}
repo: Duanyll/open-gpu-kernel-modules
ai:
  - Claude Opus 4.8
  - GPT-5.6 Sol
  - Claude Opus 5.5
---

社区中为消费级显卡解锁 PCIe P2P 的驱动修改依赖于 static BAR1 映射，要求 BAR1 窗口不小于显存容量，而使用泄露 VBIOS 的 48G 魔改 4090 只提供 32G 的 BAR1 窗口，因此无法启用 P2P，多卡训练时 NCCL 会停滞在初始化阶段。本文分析这一问题的成因，并给出一种基于动态 BAR1 的逐分配映射方案，在只修改内核模块、不改动用户态的前提下保留全部 48G 显存，同时使 P2P 带宽达到 PCIe Gen4 x16 的水平。

本项目从源码调研、代码实现到上机调试的大部分具体工作由我指挥 Claude 完成，代码审查和本文的文字编辑也借助了 Codex 和 Claude，文末的「AI 使用披露」一节说明了人和 agent 各自承担的工作。

::: warning
**免责声明**：本项目是非官方的社区修改，与 NVIDIA 无关，也不提供任何担保。魔改的 48G 4090 本来就不在官方保修范围之内，但直接覆盖内核模块的操作仍然存在风险，请自行做好备份并承担后果。
:::

## TL;DR

::: tip
- **背景**：社区为 4090 和 5090 解锁 P2P 的方法是将 GH100 的 **static BAR1 identity 映射** 移植到消费级显卡上，而这一机制要求 `BAR1 窗口 ≥ 显存容量`。
- **问题**：使用泄露 VBIOS 的 48G 4090 只有 **32G BAR1 和 48G 显存**，由于 `BAR1 < FB`，static BAR1 无法启用，P2P 能力位始终为 false，NCCL 因此停滞在建立连接的阶段。
- **方案**：将映射的粒度从整块显存缩小到单个分配，在 peer 映射每一块分配时调用驱动中已有的动态 BAR1 机制（`kbusMapFbAperture`），把这块分配单独映射进对端的 BAR1。借助 GMMU 提供的一层地址翻译，位于 32G 以上的显存同样能够通过 32G 的 BAR1 窗口访问，而 NCCL 默认只共享几十至数百 MB 的显存，BAR1 的容量绰绰有余。
- **结果**：方案在 Intel Xeon 和 AMD EPYC 7002 两套平台上都通过了数据校验，并且保留了全部 48G 显存。在 8 卡 Xeon 平台上，DDP 训练的速度提升约 **1.7×**；在受 sysmem staging 拖累更严重的 4 卡 EPYC 7302 平台上，NCCL all-reduce 的 busbw 从 **4.1 提升到 25.15 GB/s（6.1×）**，DDP 的单步耗时从 **1203.7 降到 109.5 ms（约 11×）**。

:::

## 背景：消费级显卡的 P2P 解锁

### 前人的工作

数据中心卡（例如 A100、H100）之间可以通过 PCIe 或 NVLink 进行 GPU 到 GPU 的点对点（peer-to-peer, P2P）读写，从而使 NCCL 的 all-reduce 等集合通信绕过 CPU 和系统内存，获得更高的带宽和更低的延迟。GeForce 系列显卡在硬件上同样具备这一能力，但 NVIDIA 出于产品线划分的考虑在驱动中将其禁用了。

[geohot（tinygrad）](https://github.com/tinygrad/open-gpu-kernel-modules) 最早发现，只要修改开源的 `nvidia-open` 内核模块，把 GH100（Hopper）处理 PCIe P2P 的逻辑移植到 AD102（4090）和 GB202（5090）上，就能为消费级显卡解锁 P2P，并且不需要修改用户态。本文所说的「不修改用户态」，是指 CUDA、NCCL 等用户态组件都按照官方文档所定义的方式工作，用户只需要遵循文档中的最佳实践，而不需要调用内部 API 或者修改二进制文件：驱动报告 P2P 能力之后，`cudaDeviceCanAccessPeer` 会直接返回 true，NCCL 也会按照其文档所描述的拓扑规则选择 P2P 路径。这一做法此后经过了社区的反复验证，本项目沿用了 geohot 的原版、后续的精简版以及 [nimlgen 增加 5090 支持的一系列 fork](https://github.com/aikitoria/open-gpu-kernel-modules)，而 harrychen 的 [RTX 5090 P2P 实践](https://harrychen.xyz/2026/03/22/enable-pcie-p2p-on-rtx-5090/) 则详细记录了带宽、ACS 和 `NCCL_P2P_LEVEL` 等实际部署中的问题。

这套修改还存在打包的问题。为了能够直接通过 `apt install` 安装，最好将其做成 DKMS 包，而其中真正麻烦的是如何可靠地替换 `ubuntu-drivers` 安装的预编译内核模块；如果改用 Debian 和 NVIDIA 官方的 DKMS 驱动包，则只需要给源码打上 patch 即可，具体的打包方法见后文。

### static BAR1 identity 映射的原理

GH100 的 BAR1 P2P 机制本质上是把对端 GPU 的整块显存视为一段挂在 BAR1 物理基址上的「系统内存」。BAR1 是 GPU 在 PCIe 地址空间中开放的一个窗口（aperture），CPU 或其他 PCIe 设备对这个窗口的访问最终都会落到 GPU 的显存上。

在修改后的代码中，source GPU 为每个 peer 页填写的 PTE 物理地址由一个简单的线性公式给出：

```
peer_bus_addr = bar1BusAddr + fbPhysOffset
```

其中 `bar1BusAddr = gpumgrGetGpuPhysFbAddr(peerGpu)` 是对端 BAR1 的 PCIe 基址，`fbPhysOffset` 是这块显存在对端显存中的物理偏移。同时，修改后的代码把 GMMU 的 `PEER` aperture 改写为 `SYS_NONCOH`，使地址域指向系统内存，这样 source GPU 发出的 DMA 请求就会由 PCIe 路由到对端的 BAR1 窗口，并最终命中对端显存中的对应位置。

这一方案依赖于 static BAR1，也就是由驱动一次性地将 `[0, 整块显存)` identity-map 到 BAR1 窗口，使 BAR1 中的偏移 `x` 始终对应显存中的偏移 `x`，所以只有在 **BAR1 窗口 ≥ 显存容量** 时这个映射才能够成立：

```c
// kern_bus_gh100.c: kbusIsPcieBar1P2PMappingSupported_GH100
if (!kbusIsStaticBar1Enabled(pGpu0, ...) || !kbusIsStaticBar1Enabled(pGpu1, ...))
    return NV_FALSE;   // 只要有一端没开 static BAR1，P2P 能力位直接 false
```

而 `kbusIsStaticBar1Supported_TU102` 中硬编码了尺寸检查：`FORCE_ENABLE` 模式要求 `BAR1 ≥ client 可见显存`，`AUTO` 模式的要求则更高，还需要额外容纳 doorbell、console 和 512MB 的 padding，并且没有任何 regkey 能够绕过这项检查。

普通的 4090 具有 24G 显存和 24G BAR1，5090 则是 32G 显存和 32G BAR1，RTX Pro 和 GH100 的 BAR1 更加宽裕，它们都满足 `BAR1 ≥ FB`，因此原方案能够在这些显卡上正常工作。

### 48G 魔改 4090 与 BAR1 窗口

NVIDIA 曾经泄露过一版能让 AD102 使用 48G 显存的 VBIOS，第三方厂商配合复用 RTX 3090 Ti 的 PCB 设计（正反两面共 24 颗显存颗粒），就能够制造出可以被 NVIDIA 原版驱动完整识别的 **48G 4090**。对于单卡的大模型推理来说，多出来的 24G 显存具有相当大的实际价值。

然而这版 VBIOS 只开放了 **32G 的 BAR1 窗口**，并且由于修改 BAR1 大小需要绕过 VBIOS 的签名校验，目前没有将其扩大到 64G 的可行方法，因此在多卡训练时会出现如下的连锁问题：

```{=latex}
\begin{tikzpicture}[
    font=\footnotesize,
    node distance=0.5cm,
    box/.style={draw, thick, align=center, inner sep=5pt, minimum width=6.4cm},
    flow/.style={-{Latex}, thick}
]
\node[box] (A) {48G 4090\\32G BAR1 $<$ 48G 显存};
\node[box, below=of A] (B) {static BAR1 尺寸检查\\要求 BAR1 $\ge$ 显存};
\node[box, below=0.9cm of B] (C) {static BAR1 无法启用};
\node[box, below=of C] (D) {kbusIsPcieBar1P2PMappingSupported\\返回 NV\_FALSE};
\node[box, below=of D] (E) {p2pCaps.bar1Supported = false};
\node[box, below=of E] (F) {mod 把 forceP2PType 钉死成 BAR1P2P\\没有回退路径};
\node[box, below=of F] (G) {NCCL 建链阶段停滞};

\draw[flow] (B) -- node[right, red] {检查失败} (C);
\foreach \a/\b in {A/B, C/D, D/E, E/F, F/G}
    \draw[flow] (\a) -- (\b);
\end{tikzpicture}
```

由于 `BAR1 < FB`，static BAR1 在任何模式下都无法启用，P2P 能力位始终为 false，而 mod 又把 `forceP2PType` 固定为 BAR1P2P，没有提供回退的路径，所以 NCCL 会一直停滞在建立连接的阶段，这就是多卡训练卡在初始化阶段的原因。

问题的根源在于显存容量为 48G，而能够暴露给 peer 的 BAR1 窗口只有 32G：

```{=latex}
\begin{tikzpicture}[
    font=\footnotesize,
    lbl/.style={font=\scriptsize}
]
% 48G FB column
\draw[thick] (0,0) rectangle (2.6,7);
\node[lbl, rotate=90] at (-0.5,3.5) {48G FB};
\draw[dashed, thick, red] (0,4.667) -- (2.6,4.667);
\node[lbl, red] at (1.3,4.95) {32G line};
\fill[blue!18] (0,0.6) rectangle (2.6,1.3);
\node[lbl] at (1.3,0.95) {alloc A (low)};
\fill[orange!35] (0,5.6) rectangle (2.6,6.3);
\node[lbl] at (1.3,5.95) {alloc B ($>$32G)};

% BAR1 window column
\draw[thick] (7,0) rectangle (9.6,4.667);
\node[lbl, rotate=90] at (10.1,2.3) {32G BAR1 window};
\node[lbl] at (8.3,-0.55) {peer PCIe bus address};

% arrows
\draw[-{Latex}, thick, blue] (2.6,0.95) to[out=0,in=180] (7,0.95);
\node[lbl, blue] at (4.8,1.35) {bus $=$ base $+$ off$_A$};

\draw[-{Latex}, thick, red] (2.6,5.95) to[out=0,in=180] (9.9,5.6);
\node[lbl, red] at (5.0,6.35) {bus $=$ base $+$ off$_B$};
\node[lbl, red, align=center] at (8.9,5.2) {overshoots\\the window};

\end{tikzpicture}
```

位于低 32G 的分配 A 编码出的地址 `base + offsetA` 仍然落在窗口之内，而一旦分配 B 的物理偏移超过 32G，`base + offsetB` 就会越过 BAR1 窗口的边界，这样编码出的总线地址不再指向任何有效的映射，其后果只能是数据损坏或者设备挂死。

一种自然的思路是沿用传统的做法。显存容量大于 BAR1 窗口是早期显卡普遍面临的情况，驱动需要按需 pin 和 map 显存页，在 BAR1 上维护分页映射，而 32G 的窗口相对于 48G 显存并不算小，即使需要换页，其频率和性能开销看起来也可以接受，因此首先需要确认 NVIDIA 驱动中是否已经存在可以复用的分页映射路径。

## 两种被否定的思路

在「只修改驱动、不改动用户态」的约束下，可以考虑三个方向。前两个方向或者代价过高，或者在现有约束下无法实现，但对它们的分析明确了问题的边界，并且直接引出了第三种方案，因此下面依次进行讨论。

```{=latex}
\begin{tikzpicture}[
    font=\footnotesize,
    node distance=0.5cm and 1.1cm,
    box/.style={draw, thick, align=center, inner sep=5pt},
    method/.style={box, minimum width=4cm},
    result/.style={box, align=left, minimum width=3.4cm},
    flow/.style={-{Latex}, thick}
]
\newcommand{\ok}{\textcolor{green!45!black}{$\checkmark$}}
\newcommand{\bad}{\textcolor{red}{$\times$}}

\node[box] (P) {48G 4090 P2P\\纯驱动 $\cdot$ 不改用户态};
\node[method, right=of P] (M2) {方法二\\只把 P2P buffer 钉低地址};
\node[method, above=of M2] (M1) {方法一\\裁显存到 32G};
\node[method, below=of M2] (M3) {方法三\\动态 BAR1 逐分配映射};

\node[result, right=of M1] (R1) {\ok{} 技术上能跑\\\bad{} 丢 18G，拒绝};
\node[result, right=of M2] (R2) {\bad{} 分配时无法识别\\\phantom{\bad} 哪块会被 P2P};
\node[result, right=of M3] (R3) {\ok{} 保住 48G\\\ok{} 满带宽\\\ok{} 已上机验证};

\draw[flow] (P) -- (M2);
\draw[flow] (P.east) -- ++(0.55,0) |- (M1);
\draw[flow] (P.east) -- ++(0.55,0) |- (M3);
\foreach \i in {1, 2, 3}
    \draw[flow] (M\i) -- (R\i);
\end{tikzpicture}
```

### 方法一：把显存裁到 BAR1 以内

既然 5090（32G BAR1 + 32G 显存）能够正常工作，最直接的办法就是把 48G 4090 对外提供的可分配显存限制在 32G 以内，从而满足 static BAR1 的尺寸要求，现有的 mod 也不需要任何修改。

这一做法甚至不需要修改源码，只需要设置两个 NVIDIA 官方的 regkey 即可：

```
# /etc/modprobe.d/nvidia-48g-p2p.conf
options nvidia NVreg_RegistryDwords="OverrideFbSize=30720;RMForceStaticBar1=1"
```

`OverrideFbSize`（单位为 MB）会在可用显存区域的顶部插入一段 reserved region，并将其从 PMA 的可分配池中移除，使 `client 可见显存` 降到 32G 以下；`RMForceStaticBar1=1` 则强制驱动进入 `FORCE_ENABLE` 分支，这是因为 `AUTO` 模式检查的是未经裁剪的顶部 limit，仍然无法通过。

这一方案在技术上可行，但我肯定不会接受：购买 48G 显卡的目的就是使用这 48G 显存，为了启用 P2P 而通过 regkey 隐藏其中约 18G 显存，显然是本末倒置的。因此 `OverrideFbSize` 在这里仅用作诊断工具，用于验证 static BAR1 的尺寸假设。

### 方法二：只将会被 P2P 共享的内存分配在低地址

方法一的问题在于裁掉了整个 PMA 的一部分显存，然而本机 GPU 访问自己的显存并不经过 BAR1，只有 P2P 访问才需要它。由此可以考虑另一种方案：仍然让 PMA 管理全部 48G 显存，只将以后会被 peer 访问的分配限制在低 32G 中，并且让 static BAR1 只覆盖这一区域。

驱动中几乎已经具备这一方案所需的全部机制：peer 映射本来就是按分配（per-allocation）经过 UVM 的 `UVM_MAP_EXTERNAL_ALLOCATION` 进行的，static BAR1 区域可以缩小，分配位于 static 区域之外时已经有 dynamic 回退，而将分配限制在低地址的原语（`PMA_ALLOCATE_SPECIFY_ADDRESS_RANGE` / `rangeLo/rangeHi`）也已经存在。

这一方案的问题在于，驱动在进行物理分配时无法得知这块内存以后是否会被 P2P 共享：可共享的 `cuMemCreate` 和普通的 `cudaMalloc` 经过相同的分配路径，参数结构中也没有 export、shareable 或 ipc 之类的字段；「可导出」的属性是在分配完成之后才通过 `DupObject` 作为独立的对象附加到物理内存上的，相关的检查也要到导出时才会发生。因此在分配阶段，内核并没有足够的信息来决定是否应当把这块内存放在低 32G 中。

如果要补充这一信息，就只能修改闭源的 CUDA 用户态，或者让内核在分配阶段获得目前并不存在的 export 意图，而这两种做法都违背了「只修改驱动、不改动用户态」的约束，所以方法二无法成立。尽管如此，对方法二的分析确认了两项重要的事实，并且直接引出了最终的方案。

## 方法三：动态 BAR1 P2P

### 逐分配的预先映射

对方法二的分析确认了两件事：其一，被 peer 共享的内存集合很小，NCCL 默认只暴露自己用于传输的 FIFO，总量通常只有几十至数百 MB；其二，这些分配会被显式地逐个映射，CUDA 和 NCCL 通过 `UvmMapExternalAllocation` 明确地告诉驱动需要映射哪一块分配。

因此我们可以把映射的粒度从整块显存缩小到单个分配：

> 每当 peer 需要映射某个分配时，使用驱动中现成的**动态 BAR1 机制**（`kbusMapFbAperture`）把**这一个分配**映射进对端 GPU 的 BAR1，取得它的 BAR1 总线地址，再让 source GPU 的 peer PTE 指向这个动态窗口的地址。

这一做法同时避开了透明分页在 inbound BAR1 上无法可靠实现的问题：对端发来的写请求是 posted transaction，一旦丢失就无法重放，而读请求又受到 PCIe completion timeout 的限制，来不及完成缺页处理、换页和重试的过程。动态方案在收到显式的映射请求时就预先建立好映射，因此在任何一次 P2P 传输到达之前，对应的页表都已经就绪。

### 为什么能够映射 32G 以上的高地址分配

动态方案与 static 方案的区别在于地址转换的过程中多了一层翻译：

- **static BAR1**：`bus = BAR1base + fbPhysOffset`，一旦分配的物理偏移超过 32G，总线地址就会越出窗口并导致数据损坏，所以这一方案严格要求 `BAR1 ≥ FB`。
- **dynamic BAR1**：先将分配映射到偏移始终位于 `0..32G` 的一个 BAR1 VA 槽位，再由 GMMU 的 PTE 把这个 BAR1 VA 翻译到 48G 显存中的任意物理页。此时总线地址为 `BAR1base + bar1VAoffset`，始终位于 32G 的窗口之内，peer 发出的 DMA 到达 BAR1 之后，再由 GMMU 定向到高地址的显存页上。

借助 GMMU 提供的这一层间接寻址，分配可以位于 48G 显存中的任意位置，需要小于 32G 的只是同时映射的 BAR1 VA 总量，而 NCCL 默认的用量只有大约 180MB。

```{=latex}
\begin{tikzpicture}[
    font=\footnotesize,
    lbl/.style={font=\scriptsize}
]
% 48G FB
\draw[thick] (0,0) rectangle (2.4,7);
\node[lbl, rotate=90] at (-0.5,3.5) {48G FB};
\draw[dashed, red] (0,4.667) -- (2.4,4.667);
\fill[orange!35] (0,5.6) rectangle (2.4,6.3);
\node[lbl] at (1.2,5.95) {alloc B ($>$32G)};

% 32G BAR1 VA
\draw[thick] (5,0) rectangle (7.4,4.667);
\node[lbl, rotate=90] at (7.85,2.3) {32G BAR1 VA};
\fill[green!30] (5,0.8) rectangle (7.4,1.4);
\node[lbl] at (6.2,1.1) {window W};
\node[lbl] at (6.2,-0.55) {W offset always $<$32G};

% GMMU indirection: W -> B
\draw[-{Latex}, thick, green!45!black] (7.4,1.1) to[out=20,in=-20] (2.4,5.95);
\node[lbl, green!45!black, align=center] at (10.3,3.6) {GMMU PTE\\remaps W to\\high FB page B};

% bus address arrow from source
\node[draw, thick, minimum width=2cm, font=\scriptsize] (src) at (6.2,6.3) {source GPU};
\draw[-{Latex}, thick, blue] (src) -- (6.2,1.4);
\node[lbl, blue, align=center] at (3.4,3.9) {peer PTE $=$\\base $+$ off$_W$\\(always in 32G)};

\end{tikzpicture}
```

### 复用 GPUDirect RDMA 的现有路径

驱动中已经有一条经过长期使用的相似路径，即 GPUDirect RDMA 和第三方 P2P 所使用的路径，它会把单个显存分配映射进 BAR1，再将其 PCIe 总线地址交给调用方：

```
nvidia_p2p_get_pages          ← nvidia-peermem 调用
  → RmP2PGetPages
    → RmThirdPartyP2PBAR1GetPages
      → kbusMapFbAperture_HAL   ← 逐分配 BAR1 映射（就是我们要的原语）
      → 总线地址 = BAR1 base + BAR1 VA
```

这条路径按照字节预算进行准入控制，也就是只比较累计的映射大小与 `BAR1 - 保留空间`；BAR1 映射既没有固定大小的数组，也没有 `MAX_*` 一类的上限，页表同样是在显存中按需分配的。GDR 的使用者是网卡，而这里的使用者是 peer GPU，两者需要的是同一套 `kbusMapFbAperture` 机制。

在容量方面，AD102 的 BAR1 映射只受到 32G VA 的约束，足以容纳数千到上万条大小为数 MB 的映射。根据 NCCL 2.30.7 的源码，关闭 user-buffer 注册时的默认用量如下：

| 拓扑（PCIe，无 NVLink，registration 关） | 每 GPU 独立映射数 | 每 GPU 总字节 |
| ---------------------------------------- | ----------------- | ------------- |
| 2-GPU all-reduce (ring)                  | ~4                | ~24 MB        |
| 8-GPU all-reduce (ring)                  | ~16               | ~96 MB        |
| 8-GPU 同时跑 coll + a2a（典型默认）      | ~30               | ~180 MB       |

可见默认用量约为 30 条映射、180MB，相比于 32GB 的可用空间仍然有两到三个数量级的余量。

### 实现：在 static 与 dynamic 之间自适应

代码修改的核心是在 `nv_gpu_ops.c` 中增加逐分配的动态 BAR1 窗口，并使用这个窗口的地址编码 peer PTE，相关的改动都带有 `METHOD3` 注释以便检索。调用路径如下：

```{=latex}
\begin{tikzpicture}[
    font=\footnotesize,
    node distance=0.5cm and 1.6cm,
    box/.style={draw, thick, align=center, inner sep=5pt},
    decision/.style={box, diamond, aspect=2.4, inner sep=1pt},
    flow/.style={-{Latex}, thick}
]
\node[box] (A) {UVM: UvmMapExternalAllocation\\（逐分配，显式）};
\node[box, below=of A] (B) {nvGpuOpsBuildExternalAllocPtes};
\node[decision, below=of B] (C) {对端 static BAR1\\是否启用？};
\node[box, right=of C] (D) {走原 static identity\\bus = dmaBase + fbOffset\\行为完全不变};
\node[box, below=0.9cm of C] (E) {\_nvGpuOpsDynBar1GetOrCreate\\懒创建动态窗口};
\node[box, below=of E] (F) {kbusMapFbAperture\_HAL\\把分配映进对端 BAR1};
\node[box, below=of F] (G) {memdescMapIommu\\窗口 IOMMU-map 进 source IOVA};
\node[box, below=of G] (H) {编码 peer PTE =\\windowDmaBase + offset};

\draw[flow] (C) -- node[above] {正常卡} (D);
\draw[flow] (C) -- node[right] {48G 卡} (E);
\foreach \a/\b in {A/B, B/C, E/F, F/G, G/H}
    \draw[flow] (\a) -- (\b);
\end{tikzpicture}
```

动态路径不能无条件地启用，因为普通显卡的 static 区域已经占用了 BAR1 VA，在此之上继续创建动态窗口会耗尽地址空间。因此代码根据对端是否启用了 static BAR1 来选择路径，普通显卡保持原有的行为，只有 `BAR1 < FB` 的 48G 卡才会使用动态窗口。

```c
// nv_gpu_ops.c —— orchestrator 里的自适应门禁
if (isBar1P2PSupported &&
    !kbusIsStaticBar1Enabled(pAdjustedMemDesc->pGpu,
                             GPU_GET_KERNEL_BUS(pAdjustedMemDesc->pGpu)))
{
    // 对端 BAR1 < FB（如 48G 4090）：把这一个分配单独映进对端 BAR1，
    // 拿到 source 可见的窗口 DMA base，用来编码 peer PTE。
    status = _nvGpuOpsDynBar1GetOrCreate(vaSpace->device->rmSubDevice,
                                         pMappingGpu, pAdjustedMemDesc->pGpu,
                                         pAdjustedMemDesc, hMemory, &dynBar1DmaBase);
    if (status != NV_OK) goto freeGpaMemdesc;

    // 显式的模式标志——不要用 dynBar1DmaBase != 0 反推（IOVA 0 也可能是合法地址）
    dynBar1Mapped = NV_TRUE;
}
```

PTE 的编码同样分为两条路径：动态窗口在 BAR1 VA 中是连续的，因此第 `i` 页的地址等于窗口基址加上该页在分配内的偏移，而 static 模式则保持原有的实现：

```c
if (bDynBar1Mapped)
{
    // METHOD3（动态）：这个分配被单独映进了对端 BAR1，dynBar1DmaBase 是
    // 该窗口在 source 侧可见的基址。窗口连续，故第 i 页 = 基址 + 分配内偏移。
    if ((offset + size) > memdescGetSize(pMemDesc)) { /* 防御性越界拒绝 */ }
    for (i = 0; i < pteCount; i++)
        physicalAddresses[i] = dynBar1DmaBase + offset + i * (NvU64)mappingPageSize;
}
else
{
    // static identity 区（正常卡，BAR1 >= FB）：peer 地址 = 区基址 + FB 偏移
    kbusGetBar1P2PDmaInfo_HAL(pMappingGpu, pRemoteGpu, ..., &dmaBaseAddress, &dmaSize);
    // physicalAddresses[] 里已经是 FB 偏移，叠加区基址即可
}
```

动态窗口由 `_nvGpuOpsDynBar1Create` 创建，其整体流程沿用了 `third_party_p2p.c` 的做法，分为以下三步：

```c
// 1. 把分配映进对端 GPU 的 BAR1（动态孔径）。
//    不带 ALLOW_DISCONTIG：线性编码要求单段连续的 BAR1 VA。
status = kbusMapFbAperture_HAL(pRemoteGpu, pRemoteKernelBus,
                               pAllocMemDesc, mrangeMake(0, mapSize),
                               &memArea, BUS_MAP_FB_FLAGS_MAP_UNICAST, NULL);
// ...拿不到单段就报错回滚，绝不用多段线性编码（那是数据损坏级的 bug）
if (memArea.numRanges != 1) { status = NV_ERR_INVALID_STATE; goto fail; }

windowPhys = gpumgrGetGpuPhysFbAddr(pRemoteGpu) + memArea.pRanges[0].start;

// 2. 把对端 BAR1 窗口描述成 sysmem，IOMMU-map 进 source GPU 的 IOVA 空间。
//    窗口 memdesc 必须以 pRemoteGpu（FB/BAR1 的 owner）为 owner，
//    否则 osIovaMap 里的 IS_FB_OFFSET 判在本地 GPU 上、走不到跨设备 DMA 路径。
memdescCreate(&pWin, pRemoteGpu, mapSize, 0, NV_MEMORY_CONTIGUOUS,
              ADDR_SYSMEM, NV_MEMORY_UNCACHED, MEMDESC_FLAGS_NONE);
memdescDescribe(pWin, ADDR_SYSMEM, windowPhys, mapSize);
memdescMapIommu(pWin, pMappingGpu->busInfo.iovaspaceId);

// 3. 取窗口在 source 侧可见的 DMA base，登记进按 dup 句柄索引的链表，引用计数管生命周期。
memdescGetPtePhysAddrsForGpu(pWin, pMappingGpu, AT_GPU, 0, 0, 1, &dmaBase);
```

除此之外还需要几项配套的修改：由于动态模式不依赖 static BAR1，需要放开 `kern_bus_gh100.c` 中的能力门禁；只有在两端都启用了 static BAR1 时，才建立 per-pair 的 static IOMMU 映射；此外还需要修正 `nvGpuOpsGetP2PCaps`，使其在 static BAR1 关闭时向 UVM 上报 `bar1DmaAddress/Size = 0`，同时仍然报告 `p2pLink = PCIE_BAR1`。UVM 在默认的 `peer_copy_mode=PHYSICAL` 下并不会因为 base 为 0 而出错。

动态窗口的生命周期与 duped peer-memory 句柄绑定：窗口在第一次 build PTE 时创建，在 `nvGpuOpsFreeDupedHandle` 中销毁，并且在 subdevice 拆除时由 `_DestroyAll` 统一清理。代码中还增加了最小 BAR1 字节预算的检查，在超出预算时明确地报错，以免 `kbusMapFbAperture` 在不知不觉中耗尽 VA，导致更难定位的故障。

### 实现中需要注意的两个问题

以下两个问题都很难仅通过静态审查发现，只有在真实硬件上运行时才会暴露出来，它们分别导致 CUDA 初始化失败和动态窗口的 IOMMU 映射失败。

::: fold
Bug 1：多卡 CUDA 初始化失败

这一问题的现象是驱动能够正常加载，`nvidia-smi topo -p2p` 也显示 OK，但多卡的 CUDA 初始化会立即返回 `cudaErrorInitializationError`。其原因在于 CUDA 在初始化时会为所有具备 P2P 能力的可见 GPU 预先创建 NV503B P2P 对象，而 legacy 路径 `p2p_api.c` 会无条件地调用 static 版本的 `kbusGetBar1P2PDmaInfo_HAL`，在 static BAR1 未启用时触发 `pPeerDmaMemDesc != NULL` 断言并返回 `NV_ERR_NOT_SUPPORTED`，从而导致初始化失败。

修复方法是在获取 DMA 信息之前检查 `kbusIsStaticBar1Enabled(local) && kbusIsStaticBar1Enabled(remote)`，而在动态模式下保留默认的哨兵值 `dma_address=NV_U64_MAX, dma_size=0`，表示用户态没有可用的 BAR1 DMA 信息。
:::

::: fold
Bug 2：动态窗口的 IOMMU 映射失败

`_nvGpuOpsDynBar1Create` 在创建 BAR1 窗口的 memdesc 时，如果将 owner 设为 `pMappingGpu`（也就是本地的 source GPU），IOMMU 映射就会失败。`osIovaMap` 会根据 memdesc 的 owner 解析 peer 设备，再通过 `IS_FB_OFFSET(owner, windowPhys)` 判断物理地址是否位于该设备的 FB 中，而窗口的物理地址实际上位于 `pRemoteGpu` 的 BAR1 孔径内，owner 却指向本地 GPU，于是这一判断失败，代码进入 `pPriv == NULL` 分支并返回 `NV_ERR_INVALID_STATE`，无法调用跨设备的 `nv_dma_map_peer()`。

修复方法只涉及一个 token：将窗口 memdesc 的 owner 改为 `pRemoteGpu`，与 static 路径中的 `kbusEnableStaticBar1Mapping_TU102` 保持一致，而 IOMMU 映射的目标和 readback 仍然使用 `pMappingGpu` 的 iovaspace。

这类错误很难仅靠阅读代码定位，排查时最有效的线索是 `dmesg` 中的 `status 0x40 NV_ERR_INVALID_STATE`。
:::

## 实测结果

测试在两套差异较大的平台上进行：Platform A 是一台搭载 8 张显卡、跨 NUMA 的双路 Intel Xeon 服务器，Platform B 则使用单路 AMD EPYC 7302（Rome，7002 系列）和 4 张显卡。后者的 sysmem staging 性能尤其差，因此启用 P2P 前后的差距也远比 Platform A 明显。

### Platform A：双路 Xeon，8× RTX 4090 48G

Platform A 是一台双路 Intel Xeon Silver 4416+ 的无头服务器，装有 8 张 RTX 4090 **48G**（泄露 VBIOS，32G BAR1，每卡 49140 MiB），运行 Ubuntu 22.04.5 和 6.8.0-124-generic 内核，驱动为 `nvidia-595-open` 595.71.05，对应的分支是 `595.71.05-p2p-48g`。其中 GPU0–3 位于 NUMA0，GPU4–7 位于 NUMA1。

#### Baseline：原版驱动（无 patch）

使用原版的 595.71.05 open 驱动时，`nvidia-smi topo -p2p r/w` 显示所有卡对都是 **CNS**（Chipset not supported），P2P 不可用，这符合 GeForce 的产品设定，此时 all-reduce 全程经过 sysmem/SHM：

| 配置                | algbw (GB/s) | busbw (GB/s) |
| ------------------- | ------------ | ------------ |
| 4 卡 NUMA0 (GPU0–3) | 11.2         | **16.8**     |
| 8 卡 (全部)         | 8.1          | **14.2**     |

#### Patch 后：方法三动态 BAR1 P2P

应用动态 BAR1 patch 之后，`nvidia-smi topo -p2p r/w` 显示所有卡对都是 **OK**。使用自定义的 `p2pcheck.cu` 测试 `cudaMemcpyPeer`（256 MB，包含数据校验）的结果如下：

| 配置                   | 结果                                  |
| ---------------------- | ------------------------------------- |
| GPU0–3（单 NUMA）      | 全部 12 对 **22.7 GB/s**，正确性 PASS |
| 全部 8 卡（含跨 NUMA） | 全部 56 对 **22.7 GB/s**，正确性 PASS |

跨 NUMA 的卡对（topo 显示为 `SYS`）同样能够达到完整的 P2P 带宽，说明 IOMMU 和 root complex 能够通过 CPU 之间的互联转发 BAR1 P2P 流量，并且 `dmesg` 中没有任何报错。

NCCL `all_reduce_perf` 的测试结果（峰值 busbw @ 1 GiB）如下：

| 配置            | 原版（无 P2P） | patched 默认 | patched + `NCCL_P2P_LEVEL=SYS` | 正确性  |
| --------------- | -------------- | ------------ | ------------------------------ | ------- |
| 4 卡 NUMA0      | 16.8           | 15.2 (SHM)   | **20.4** (P2P)                 | 0 wrong |
| 8 卡（跨 NUMA） | 14.2           | —            | **20.46** (P2P)                | 0 wrong |

::: note
**需要特别注意**：在这台具有多个 host bridge 的服务器上，NCCL 会将 GPU 之间的距离判断为跨 PCIe host bridge 的 `NODE`，超出了默认的 `NCCL_P2P_LEVEL`，于是静默地回退到经过 sysmem 的 SHM，测试结果也随之回到原版驱动的水平。NCCL 文档中的 `NCCL_P2P_LEVEL` 环境变量正是用于控制这一行为的，设置 **`NCCL_P2P_LEVEL=SYS`** 之后，NCCL 会在跨 host bridge 的卡对之间同样使用 P2P，日志中也会显示 `via P2P/direct pointer`。
:::

#### PyTorch DDP 训练

DDP 训练测试使用一个合成的 403M 参数 MLP 模型，每一步需要对 1611 MB 的梯度执行 all-reduce，启动命令为 `torchrun --nproc_per_node=N`，使用 torch 2.8 自带的 NCCL 2.27.3。

| 配置                            | ms/step | steps/s | all-reduce busbw | final loss |
| ------------------------------- | ------- | ------- | ---------------- | ---------- |
| 4 卡 P2P (`NCCL_P2P_LEVEL=SYS`) | 134.7   | 7.4     | ~17.9 GB/s       | 1.0042     |
| 8 卡 P2P (`NCCL_P2P_LEVEL=SYS`) | 153.4   | 6.5     | ~18.4 GB/s       | 1.0005     |
| 8 卡默认 (SHM，无 P2P)          | 259.5   | 3.9     | ~10.9 GB/s       | 1.0007     |

8 卡 DDP 的 step time 改善了约 **1.7×**，收敛结果正常，训练过程中没有出现挂起或报错，并且测试结束后 GPU 显存能够完全释放，动态映射的生命周期管理没有泄漏。

### Platform B：EPYC 7302，4× RTX 4090 48G

Platform B 使用单路 AMD EPYC 7302（Rome，7002 系列）和 4 张 RTX 4090 48G，所有 GPU 都位于同一个 NUMA 节点，卡对之间的距离为 `NODE/PHB`。系统同样运行 6.8.0-124 内核和 595.71.05 open 驱动，开启了 IOMMU（AMD-Vi），并关闭了 ACS redirect（`ReqRedir-` / `CmpltRedir-`）。这一平台上测试的驱动还包含了显式的 `bDynBar1Mapped` 标志、BAR1 耗尽时的日志以及对混合 static/dynamic 卡对的拒绝等正确性加固。

EPYC Rome 在没有 P2P 时的基线性能很差，因为经由 sysmem staging 的数据传输会受到 I/O die 的明显限制，也正是由于这一瓶颈，动态 BAR1 P2P 在这台机器上带来了六到十一倍的提升。

| 测试                               | 原版 / SHM（无 P2P）              | patched + `NCCL_P2P_LEVEL=SYS`    | 提升     | 正确性            |
| ---------------------------------- | --------------------------------- | --------------------------------- | -------- | ----------------- |
| `p2pcheck` peer copy（全部 12 对） | CNS                               | **26.3 GB/s**                     | —        | 全部校验通过      |
| NCCL 4 卡 all-reduce busbw         | **4.1 GB/s**                      | **25.15 GB/s**                    | **6.1×** | 0 wrong           |
| 4 卡 DDP（403M 参数）              | **1203.7 ms/step**（2.0 GB/s AR） | **109.5 ms/step**（22.1 GB/s AR） | **11×**  | final loss 0.9996 |

::: note
在 sysmem staging 受限于 I/O die 的平台上，P2P 直接决定了多卡训练是否具有实用价值：在 EPYC 7302 上，NCCL busbw 从 4.1 GB/s 提高到 25.15 GB/s，DDP 的单步耗时从 1203.7 ms 降低到 109.5 ms。
:::

Platform B 上的全部测试同样通过了数据校验，`dmesg` 中没有报错，动态映射也没有泄漏。这也表明方法三适用于不同的平台，在换用 AMD Rome 以及不同的 PCIe 拓扑和 ACS 配置之后，动态 BAR1 路径同样成立，并且收益更加显著。

综合两套平台的结果，在 48G 显存、32G BAR1 的 RTX 4090 上，逐分配的动态 BAR1 P2P 能够在只修改驱动的条件下保证数据正确，并且达到 PCIe Gen4 的 P2P 带宽；无论是 8 卡跨 NUMA 还是 4 卡单路 EPYC 的配置都可以使用，全部 48G 显存也得以保留。

## 如何使用

代码位于[我的 fork](https://github.com/duanyll/open-gpu-kernel-modules) 中，按照驱动版本维护 `*-p2p-48g` 分支，例如 `595.71.05-p2p-48g` 和 `590.48.01-p2p-48g`。此外仓库还提供了适用于 Debian 的离线 DKMS 包，可以在目标机上直接通过 `apt install` 安装，并且在内核升级之后自动重新编译，不需要反复执行 `make install`。

### 前置条件与注意事项

::: warning
- 这个包针对的是 **Debian + NVIDIA CUDA apt 仓库** 的包命名体系（`nvidia-kernel-open-dkms`、`firmware-nvidia-gsp = <ver>`）。Ubuntu 中由 `ubuntu-drivers` 安装的预编译模块遵循另一套逻辑，覆盖其中预编译的 `.ko` 相当麻烦，因此不在这个包的支持范围之内。
- `<ver>` 必须与分支的驱动版本一致。
- 目前的 v1 版本建议只在以下条件下使用：**同构节点**（同一节点只安装同型号的显卡，不要混用 48G 动态卡与普通的 static 卡）、**NCCL 默认的 P2P transport**、**每个进程对应一个 GPU rank**，并且关闭大 buffer 的注册（`NCCL_LOCAL_REGISTER=0 NCCL_GRAPH_REGISTER=0`）。v1 **不支持** `cudaMallocManaged` 的跨卡迁移和 `uvm_peer_copy=virt`。

:::

### 用 DKMS 包安装

这个包通过 `Conflicts`/`Replaces` 替换官方的 `nvidia-kernel-open-dkms`，并且声明了 `Provides: nvidia-kernel-<ver>`，因此 apt 只会替换 stock 的内核模块包，而用户态组件（`nvidia-driver-cuda`、`libcuda1` 等）保持不变。打过 patch 的源码直接包含在 `.deb` 中，DKMS 可以在目标机上完全离线地编译。

```sh
# 自己从分支构建 .deb（需要 dpkg-deb；版本从 version.mk 读，打包脚本与版本无关）
packaging/dkms/build-deb.sh
#  -> packaging/dkms/nvidia-open-p2p-dkms_<ver>-1_all.deb

# 在目标机上安装
sudo apt install ./nvidia-open-p2p-dkms_<ver>-1_all.deb
```

postinst 脚本会为每个已安装头文件的内核执行 `dkms build/install`，但不会热重载正在运行的驱动，新的模块在下次重启之后生效。

> 打包过程中只有 `dkms.conf` 是手写的。源码树自带的 `kernel-open/dkms.conf` 是供 `nvidia-installer` 使用的模板，其中包含 `__VERSION_STRING`、`__DKMS_MODULES` 等尚未展开的占位符，DKMS 无法直接使用，因此包内会生成一份显式列出 5 个模块的 `dkms.conf`，而其余的构建文件（`Makefile`、`Kbuild`、`conftest.sh` 等）都与 stock 的 `nvidia-kernel-open-dkms` 保持一致。

### 运行时

安装并重启之后，可以使用以下命令验证 P2P 是否已经启用，并设置相关的环境变量：

```sh
# 验证 P2P 能力（应看到卡对之间 OK 而不是 CNS）
nvidia-smi topo -p2p r
nvidia-smi topo -p2p w

# NCCL 实用环境变量
export NCCL_P2P_LEVEL=SYS            # 多 host-bridge 机器上必须，否则默默回退 SHM
export NCCL_LOCAL_REGISTER=0         # v1 建议：别把大 user buffer 映进 BAR1
export NCCL_GRAPH_REGISTER=0
export NCCL_DEBUG=INFO               # 确认日志里是 via P2P/direct pointer
```

PCIe 的 **ACS redirect** 会把 P2P 流量强制送往 root complex，因此在开启 ACS redirect 时，P2P 能否工作取决于 root complex 能否转发这些流量。本文的两套平台中，Platform B 关闭了 ACS redirect，Platform A 则保持开启，其 root complex 在 IOMMU 的介入下同样能够完成跨 root complex 的 P2P 转发。

## AI 使用披露

本项目从源码调研、代码实现到上机验证的大部分具体工作，都是由我指挥 Claude（Opus 4.8，1M 上下文）完成的，后续的静态代码审查和本文的文字编辑也使用了 Codex 和 Claude。下面根据仓库中保留的会话记录，说明人和 agent 在这个项目中分别承担的工作。

### 人负责判断方向，agent 负责验证细节

在第一条 prompt 中，我向 Claude 说明了问题的背景、约束和初步的判断：

> 这个仓库是对 nvidia.ko 的 fork……现在我们的挑战是，有一种 48G 的 4090 显卡……这版泄漏的 vbios 只提供了 32G 的 BAR1 窗口……解决此问题的正道应该是，想办法搞出一套正确地在 bar1 窗口上 pin+map，维护分页映射的逻辑来……现在请你帮我深入分析一下这个方案，nvidia 驱动里会不会有现成的、能正确处理此分页映射逻辑的代码分支？

我提供的主要是方向判断和领域知识，包括问题的本质、「只修改驱动、不改动用户态」的约束，以及优先寻找现有分页映射路径的思路，而 Claude 负责在几十万行驱动代码中验证这些判断，并提出了三个候选方案。此后的方向选择同样由人决定：

- 否决方法一，因为损失显存的代价无法接受；
- 要求 Claude 使用子 agent 并行检查 RM 与 NCCL 的源码，并根据 NCCL 的实际行为核算映射需求；
- 判断方法三值得实现，并进一步确认 AD102 能够容纳的映射条数是否足以支持 NCCL。

映射容量直接决定了方法三是否可用。Claude 通过子 agent 分别检查了 RM 中 BAR1 的簿记结构和 NCCL 建立的连接数量，得出了「没有固定的条数上限，只受 32G VA 约束，NCCL 默认约需 30 条」的结论，而我提供的 harrychen 的 GDR 文章和 aikitoria 的 issue 则用于交叉验证消费级显卡上的 BAR1 映射路径确实可用。

```{=latex}
\begin{tikzpicture}[
    font=\footnotesize,
    y=-0.7cm,  % 纵坐标是行号，向下数：第 n 条消息画在 y=n
    who/.style={draw, thick, align=center, inner sep=5pt, text depth=2pt, minimum height=1cm, anchor=south},
    ask/.style={-{Latex}, thick},
    reply/.style={ask, dashed},
    caption/.style={above, align=center, inner sep=2pt, text depth=2pt}
]
% 参与者和生命线
\node[who] (U) at (0,-0.7)     {我 (duanyll)};
\node[who] (C) at (5.05,-0.7)  {Claude (Opus 4.8)};
\node[who] (S) at (11.3,-0.7)  {子 Agents};
\node[who] (H) at (13.7,-0.7)  {硬件测试机\\（Xeon / EPYC）};
\node[who] (X) at (15.85,-0.7) {Codex};
\foreach \p in {U, C, S, H, X}
    \draw[gray] (\p.south) -- (\p |- 0,19.8);

% \msg[标签选项]{样式}{行}{从}{到}{文字}
% 标签默认在箭头中点上方。箭头跨过别的生命线时，用 pos（0 起点，1 终点）
% 把标签挪到 Claude 和子 Agents 之间的空档里，免得被生命线穿过
\newcommand{\msg}[6][]{\draw[#2] (#4 |- 0,#3) -- node[caption, #1] {#6} (#5 |- 0,#3);}

\msg{ask}{1}{U}{C}{交代背景+约束+直觉\\「有没有现成的分页映射分支？」}
\msg{ask}{2}{C}{S}{并行调研 RM/NCCL 源码}
\msg{reply}{3}{S}{C}{static BAR1 尺寸限制 $\cdot$ GDR 先例 $\cdot$ 容量论证}
\msg{reply}{4}{C}{U}{提出方法一/二/三 + 设计文档}
\msg{ask}{5}{U}{C}{「方案三有道理$\cdot$能放多少条映射？」}
\msg{ask}{6}{C}{S}{核 BAR1 簿记 + 数 NCCL 连接}
\msg{reply}{7}{S}{C}{无条数上限，默认仅 $\sim$30 条}
\msg{ask}{8}{U}{C}{「你着手改代码，我去找机器」}
\msg[pos=.36]{ask}{9}{C}{H}{DKMS 覆盖\ .ko $\cdot$ SOL 保平安}
\msg[pos=.64]{reply}{10}{H}{C}{dmesg: NV\_ERR\_INVALID\_STATE}
\msg{ask}{11}{C}{S}{定位 root cause}
\msg{reply}{12}{S}{C}{窗口 memdesc owner 填错了}
\msg[pos=.36]{ask}{13}{C}{H}{一个 token 的修复 $\to$ 重测}
\msg[pos=.4]{reply}{14}{H}{U}{22.7 GB/s $\cdot$ 正确性 PASS}
\msg{ask}{15}{U}{X}{静态 review，检查 silent corruption}
\msg[pos=.71]{reply}{16}{X}{C}{建议补 dynamic 标志/越界校验/预算 guard}
\msg{reply}{17}{C}{U}{硬化 + 文档 + DKMS 打包}
\msg{ask}{18}{U}{X}{对照既有博客编辑本文语言}
\msg{reply}{19}{X}{U}{重写成稿 + AI 使用披露补充}
\end{tikzpicture}
```

### 人协调硬件，agent 远程调试

在上机测试阶段，我负责协调测试机并授权硬件访问，Claude 则使用 [`tmux-pilot`](https://github.com/duanyll/tmux-pilot) skill 建立 SSH 和 SOL 会话、配置串口 console，并反复执行模块的卸载、加载、编译和测试，运行 `p2pBandwidthLatencyTest` 与 NCCL。前文中 memdesc owner 的问题，就是由 Claude 派出的子 agent 根据 `dmesg` 定位并给出一行修改的。在允许 agent 重启远程服务器之前，需要由人确认 SOL 可用，以便在驱动导致系统挂死时仍然能够恢复机器。

代码完成之后，Codex 进行了一轮静态审查，重点寻找可能造成 silent corruption 的问题，包括以 `dynBar1DmaBase != 0` 充当模式标志的歧义、`size == 0` 的语义、单段 BAR1 VA 的假设以及 managed memory 路径的门禁。这些审查意见交由 Claude 复核，确认之后逐项修复，无法支持的部分则写入了已知限制。由代码作者以外的模型专门检查错误，通常比要求同一个模型重新审视自己的代码更加有效。

### 模型身份披露

- **源码调研、代码实现、上机调试和本文初稿**：Claude Opus 4.8（1M 上下文），相关 commit 的 `Co-Authored-By` trailer 中已有标注。
- **静态代码审查**：Codex（GPT-5.5 xhigh），主要检查正确性和 silent corruption 的风险。
- **本文文字编辑**：Codex（GPT-5.6 Sol xhigh）使用 `natural-chinese` 流程对初稿进行了第一轮编辑；此后 Claude Opus 5.5 按照本站早期文章的语言风格进行了第二轮修订，主要调整第一人称的使用、句式和书面语体。

Agent 显著降低了在陌生的内核代码中验证假设、并在真实硬件上迭代的成本，仅仅理解 RM 中 BAR1 与 IOMMU 的调用链，人工就需要数日的时间。但是问题应当如何定义、约束是否可以改变、哪个方向值得投入，以及上机的风险由谁承担，仍然需要由人来决定。

---

欢迎持有 48G 4090 的读者在同构节点上试用对应的分支，PR is welcome。如果遇到问题，请在 issue 中附上驱动版本、拓扑、复现命令和 `dmesg` 的输出。
