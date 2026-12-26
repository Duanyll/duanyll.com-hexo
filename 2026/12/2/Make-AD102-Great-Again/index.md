---
title: Make AD102 Great Again - 终极 4090 炼丹指南
tags:
  - GPU
  - NVIDIA
  - infra
cover_icons:
  - simple-icons:nvidia
  - lucide:gpu
  - lucide:lock-keyhole-open
header-includes: |
  \usetikzlibrary{arrows.meta, calc}
repo: Duanyll/ada-unlock-uefi
ai:
  - Claude Opus 5.5
  - DeepSeek-V4.1-Flash-1017
---

::: warning
老黄自己的 CEO 位置都要坐不住了，还想指望官方保修？自己动手，丰衣足食！
:::

NVIDIA 将 GeForce 产品上 FP32 累加的 tensor 运算限制在半速，而 tensor unlock 可以在 RTX 4090 上解除这一限制。解锁的效果已经有许多公开的测试，LLM 推理和其他 eager 模式的代码在解锁后快 1.1–1.2 倍，许多解锁项目的仓库也报告了相同的 GEMM 加速比。本文对比同一张 4090 解锁前后的性能，测得 BF16 GEMM 的加速比达到 1.58 倍，持续吞吐为 283 TFLOPS，是 RTX 5090 的 1.2 倍，并且高于同样使用 AD102 核心的专业卡 RTX 6000 Ada。

Tensor 半速是 NVIDIA 在 GeForce 产品上施加的三项限制之一，另外两项是禁用 PCIe P2P 和 GPUDirect RDMA（GDR），它们同样可以通过软件修改解除：P2P 使单路 4 卡机的 all-reduce 达到 25 GB/s，GDR 使两台 4 卡机之间的 all-reduce 达到 100G 线速的 96%。4090 48G 训练 diffusion 模型时很有帮助，这种改装卡的显存容量与 RTX 6000 Ada 相同，而解除三项限制所需的修改都可以由用户自行完成。

本文分享在 4090 48G 上获得上述性能的完整方案，全文分为三章，依次讨论硬件的选购与维护、需要管理员权限的驱动修改，以及用户代码的调优。下面列出所需的全部修改，各项修改的原因和测量数据在正文中给出。

::: tip
**TL;DR**

- **驱动**：按照「Software Mods」一章安装 tensor unlock、P2P mod 和 GDR mod。
- **功耗墙**：设为 450 W。
- **GEMM**：使用 `torch.compile` 的 `max-autotune-no-cudagraphs` 模式逐 block 编译模型，只将序列维度标记为动态。
- **Attention**：使用 FA2 或 SDPA 的默认路径，因果掩码通过 `is_causal=True` 指定。
- **机内通信**：`NCCL_P2P_LEVEL=SYS`。
- **跨机通信**：`NCCL_NET_GDR_LEVEL=SYS`，`NCCL_ALGO=Ring`；在 EPYC Rome 上，通过 `NCCL_GRAPH_FILE` 将与网卡位于同一象限的卡放在 ring 的末尾。

请将本文交给你的 Coding Agent，它们非常适合完成这些优化。
:::

下表列出四张卡的规格，其中最后一列是 BF16 输入、FP32 累加时 tensor core 每个 SM 每个周期的运算量：

::: l-body-outset

|  | 核心 | 显存 | 显存带宽 | 功耗墙 | 每 SM 每周期 flop |
| --- | --- | --- | ---: | ---: | ---: |
| 原厂 4090 | AD102，128 SM | 24 GB GDDR6X | 1008 GB/s | 450 W | 512 |
| 解锁 4090 48G | AD102，128 SM | **48 GB** GDDR6X | 1008 GB/s | 450 W | **1024** |
| RTX 6000 Ada | AD102，142 SM | 48 GB GDDR6，ECC | 960 GB/s | 300 W | 1024 |
| RTX 5090 | GB202，170 SM | 32 GB GDDR7 | 1792 GB/s | 575 W | 512 |

:::

下图将 BF16 的规格峰值与持续实测的吞吐放在一起比较：

::: {.figure .l-body-outset}
![](/figures/ffbf6628abd6a2a93ac3af62c8aba8655b2071a7.plotly.json){height=460}

各卡的 BF16 吞吐。斜线柱是按 boost 频率算的规格峰值，其余是持续实测；横线是实测的范围，鼠标移上去可以看出处。
:::

```{.python .cell-code}
bf16 = pd.read_csv(f"{DATA}/intro/bf16.csv")

cards = ["原厂 4090", "解锁 4090", "RTX 6000 Ada", "RTX 5090"]
metrics = {
    "spec": "规格峰值（boost 频率）",
    "gemm_default": "GEMM，cuBLAS 默认",
    "gemm_best": "GEMM，最优 kernel",
    "attention": "attention 前向",
}

def whole(s):
    return s.round().astype("Int64").astype(str)

fig = go.Figure()
for i, (metric, name) in enumerate(metrics.items()):
    part = bf16[bf16.metric == metric].set_index("card").reindex(cards)
    label = np.where(part.hi.notna(), whole(part.lo) + "–" + whole(part.hi), whole(part.tflops))
    label = np.where(part.tflops.isna(), "", label)
    fig.add_bar(
        y=cards, x=part.tflops, name=name, orientation="h",
        marker={"color": blogfig.COLORWAY[i], "pattern": {"shape": "/" if metric == "spec" else ""}},
        error_x={"type": "data", "symmetric": False, "array": part.hi - part.tflops,
                 "arrayminus": part.tflops - part.lo, "thickness": 1.5, "width": 3, "color": "#9c9c9c"},
        text=label, textposition="outside" if metric == "spec" else "inside", insidetextanchor="start",
        customdata=np.c_[label, part.note.fillna("")],
        hovertemplate="%{y}，" + name + "<br>%{customdata[0]} TFLOPS<br>%{customdata[1]}<extra></extra>",
    )
fig.update_layout(barmode="group", bargap=0.2, bargroupgap=0.05, uniformtext={"minsize": 10, "mode": "show"})
fig.update_xaxes(title="BF16 吞吐（TFLOPS）", range=[0, 400])
fig.update_yaxes(autorange="reversed", showgrid=False)
fig.show()
```

两张 4090 的实测数据来自同一张 24G 4090 在解锁前后的测量：GEMM 为 450 W 下持续 5 s 的 8192³ GEMM，attention 则取 Flux（4608 token）和 Wan 2.1（32760 token）两种形状下最快的精确 kernel。解锁卡没有官方规格，其规格峰值按照 2520 MHz 的 boost 频率和每 SM 每周期 1024 flop 推算。另外两张卡使用公开的实测数据，其中 GEMM 默认 kernel 的结果来自 [geforce-half-rate](https://github.com/juliensimon/geforce-half-rate)（`cublasGemmEx` 不指定算法，8192³，各卡使用各自的默认功耗墙，同一套测试中原厂 4090 为 156–161 TFLOPS），5090 的最优 kernel 是 [QuACK](https://github.com/Dao-AILab/quack) 为 sm120 手写的 GEMM，attention 的数据则来自 [SageAttention3 论文](https://arxiv.org/abs/2505.11594)图 4 中的 FA2 和 [FlashInfer #5539](https://github.com/flashinfer-ai/flashinfer/pull/5539)。

## Hardware Mods

4090 48G 是一种著名的改装卡，它在 AD102 核心上搭配 NVIDIA 泄露的 48G VBIOS，并在 PCB 的正反两面共贴装 24 颗显存。

以下列出大（小）规模部署 4090 48G 时可能遇到的硬件相关问题。硬件故障往往难以稳定地复现，同样的日志和症状也可能对应不同的原因，所以本章列出的日志、症状和处理方法都来自这个集群中的个案，只能作为排查时的参考。

### 供电

旧一代服务器上为 GPU 提供的供电接口一般是 CPU 8-pin，因此 4090 需要使用 8-pin 转 12VHPWR 的专用转接线，大多数热门型号服务器均可在买到正确线序和长度的定制电源线，所以不必使用 PCIe 8-pin 转 12VHPWR 的转接器。注意 12VHPWR 这一端必须非常用力地插到底。在本文的集群中，12VHPWR 没有插到底的卡在开机和空载时都表现正常，但在满功耗运行 4–20 分钟之后掉卡，日志如下：

```
NVRM: Xid (PCI:0000:81:00): 79, pid=6963, name=python, GPU has fallen off the bus.
```

掉卡之后这张卡仍然有电，BMC 也还能读到它的温度；断电并将 12VHPWR 重新插到底之后，这张卡在满功耗下烤机没有再掉卡。

::: warning
**技嘉 G292-Z20 上只能稳定运行两张 4090**

这款服务器前排两个 riser 的风道与涡轮卡的排风方向相反；后排的每个 riser 上装两张卡时，卡会在从空闲跳到满载的瞬间掉卡，可能的原因是供电不足，因此每个 riser 只能装一张。需要装 8 张卡时，超微 4124（AS-4124GS-TNR）仍然是可靠的选项。
:::

### 散热

涡轮卡要求机箱的风道与它的排风方向一致。这批卡的 VBIOS 温控十分激进：温度升高时，VBIOS 首先将风扇转速拉满，并且继续维持 450 W 的功耗，直到 88°C 左右才开始 thermal slowdown，所以在风道方向不正确时，卡会长时间工作在 85–90°C。

下图是一周的监控数据中 48G 卡的功耗和温度。其中 8 卡机 A 的机箱是为三风扇游戏卡设计的，装上双宽的涡轮卡以后，前排 4 张卡的风道与排风方向相反。

::: {.figure .l-body-outset}
![](/figures/f5d90a6e9657861631b69eb688ad5114b26ed178.plotly.json){height=420}

一周监控里 48G 卡的功耗和温度。每条线是一张卡，每个点是一个 25 W 功耗区间内 10 分钟稳定段的温度中位数。
:::

```{.python .cell-code}
thermal = pd.read_csv(f"{DATA}/hardware/thermal.csv")
# 每张卡补齐全部功耗区间，样本不够的区间留空，线在那里断开，不跨过去连
bins = np.arange(262.5, 475, 25)
cards = thermal[["group", "machine", "gpu"]].drop_duplicates()
thermal = cards.merge(pd.DataFrame({"power": bins}), how="cross").merge(
    thermal, how="left", on=["group", "machine", "gpu", "power"]
)
thermal["card"] = thermal.machine + " GPU" + thermal.gpu.astype(str)
thermal["range"] = [f"{p - 12.5:.0f}–{p + 12.5:.0f} W" for p in thermal.power]

groups = ["风道相反的槽位", "同一台机器的其余槽位", "其他机器"]
colors = [blogfig.COLORWAY[1], blogfig.COLORWAY[0], blogfig.COLORWAY[2]]
fig = px.line(
    thermal,
    x="power",
    y="temp",
    color="group",
    line_group="card",
    markers=True,
    category_orders={"group": groups},
    color_discrete_map=dict(zip(groups, colors)),
    custom_data=["card", "range", "q25", "q75", "blocks"],
    labels={"power": "功耗（W）", "temp": "温度中位数（°C）", "group": ""},
)
fig.update_traces(
    hovertemplate="%{customdata[0]}<br>%{customdata[1]}：%{y:.1f}°C"
    "（四分位 %{customdata[2]}–%{customdata[3]}）<br>%{customdata[4]} 个稳定段<extra></extra>"
)
# 其他机器只作参照，线画淡一些
fig.for_each_trace(
    lambda t: t.update(opacity=0.45, line_width=1.5, marker_size=5) if t.legendgroup == "其他机器" else None
)
fig.show()
```

风道相反的 4 张卡比同一台机器上的另外 4 张高 8.5–23.5°C，并且功耗越高，温差越大，其中最热的一张在一周内达到过 92°C。正常的 4U 后置八卡机箱则没有这一问题：超微 4124 上的 8 张卡同时以 440–450 W 烤机 6 小时，最热的一张为 77°C。

### 坏卡与保修

另一类故障在更换供电线和槽位之后仍然跟随卡本身出现（判断方法见下文的「排查与烤机」）。在本文的集群中，出现这类故障的卡在负载下，GPU 内的 GSP 固件或者显存子系统停止响应：驱动先报告 Xid 119（GSP RPC 超时）、Xid 120（GSP 异常）或者 Xid 175（显存子系统错误），然后报告 Xid 154 要求重置 GPU，而重启之后卡有可能正常工作，直到再次施加负载时重新出现故障。下面是其中一次的日志：

```
NVRM: Xid (PCI:…): 119, pid=…, name=acctg, Timeout after 45s of waiting for RPC response from GPU3 GSP! Expected function … (GSP_RM_CONTROL) sequence … (0x… 0x…).
NVRM: Xid (PCI:…): 154, GPU recovery action changed from 0x0 (None) to 0x… (GPU Reset Required)
```

确认故障跟随卡本身之后，可以直接交给商家返修，如果多次返修仍然不能修复，则可以要求更换核心。由于 48G 卡的售价比 24G 卡的收购价加上显存和改装的费用高出一截，商家有能力承担核心的保修。核心是否更换过可以通过 UUID 判断，因为 UUID 由芯片的熔丝生成，随核心一起更换。

### 重装 CPU

对于其他难以定位的故障，重新安装（reseat）CPU 往往比重置显卡更加有效。SP3 是 4094 针的大型插座，使用几年之后，散热器或者插座外框（force frame）施加的压力可能变得不均匀，导致一部分触点接触不良。在本文的集群中，下列症状都曾在重装 CPU 之后消失：

- 某根内存每次开机都被屏蔽，BMC SEL 报告 `Memory Device Disabled`，并且被屏蔽的通道还可能变化；
- 某个 PCIe 槽无法识别卡，`lspci` 中连这个槽的根端口都不存在，并且更换卡之后依然如此；
- 链路只训练到 Gen1，内核报告 `limited by 2.5 GT/s PCIe x16 link`。

请务必严格按照手册的规范重新安装 CPU。重装 CPU 需要使用扭力螺丝刀和 Torx T20 批头，超微 SP3 主板和整机的手册（[H12SSL-i](https://www.supermicro.com/manuals/motherboard/EPYC7000/MNL-2314.pdf)、[AS-4124GS-TNR](https://www.supermicro.com/manuals/superserver/4U/MNL-2302.pdf)、[AS-1124US-TNRP 快速参考](https://www.supermicro.com/QuickRefs/superserver/1U/QRG-2286.pdf)）给出的规范如下：

1. 拆下散热器，清除 CPU 顶盖上残留的硅脂。
2. 按照 3-2-1 的顺序拧下 force frame 的三颗螺丝，取出 CPU。插座的触点非常脆弱，注意不要触碰。
3. 装回 CPU，按照 1-2-3 的顺序拧紧 force frame，扭力为 16.1 kgf·cm（14.0 lbf·in，约 1.6 N·m）。
4. 按照对角的顺序拧紧散热器的四颗螺丝，扭力同样为 16.1 kgf·cm。

### 排查与烤机

- 在本文的集群中，一张卡掉卡之后，同一台机器上的所有卡都报告了 Xid 154，只能重启整机。Slurm 不会自动发现掉卡，因此需要配置健康检查（`HealthCheckProgram`），在发现掉卡时 drain 节点。
- 掉卡的机器不一定可以通过 `systemctl poweroff` 正常关机，此时需要通过 BMC 的 `chassis power off` 强制断电。
- 为了分辨问题出在卡上还是槽位上，可以将故障卡与另一个槽位的卡对调：如果故障跟随卡转移，就将卡返修；如果故障留在原来的槽位，则需要检查供电线、riser 和 CPU 插座。
- 新卡上线之前和返修回来以后都需要烤机：每张卡单独运行一个 gpu-burn，然后在此基础上叠加 nvbandwidth 的双向 H2D/D2H 拷贝（带数据校验）。

## Software Mods

本章讨论需要管理员特权才能进行的软件修改，用户代码的调优则在下一章讨论。

### Tensor Unlock

Tensor 半速由 GPU 内部的速度选择（speed select）寄存器决定。AD102 使用 `SS0`、`SS1` 两组寄存器为每种 tensor 模式选择发射率，GeForce 的熔丝把 FP32 累加的几档设为半速；这些字段在固件打开权限之前是写保护的，主机直接写 MMIO 会被丢弃。

公开的解锁方法来自 [TOTORONG 的 AD103 Windows unlocker](https://huggingface.co/TOTORONG/AD103_win_unlocker)。它基于公开的、对调试版 booter 的解密分析构造了一份 V67 参数，交给显卡自己的 Booter 固件执行；Booter 是显卡启动时运行的固件，拥有这些寄存器的写权限；payload 借助它已有的代码路径完成受保护的写入，打开 FEAT 的权限位（`FEAT_PLM`），再由主机把 `SS0`/`SS1` 写成 `0x88888888`/`0x8`（全速），最后对显卡执行一次 FLR，使 GPU 恢复到能被驱动接管的初始状态。在 4090 上，`SS0`/`SS1` 在 FLR 前后保持不变。

整个过程运行的是显卡自己的签名固件：payload 是数据，Booter 按它改变执行路径和写入的值。[Zagitta 的 gpu-unlock](https://github.com/Zagitta/gpu-unlock) 把这套事务做成了 Linux 内核模块，[JustAResearcher 的 gpu-unlock-ada](https://github.com/JustAResearcher/gpu-unlock-ada) 增加了 AD102 和其他 Ada 卡的支持，[physicsdolphin 的 nv-uefi-unlocker](https://github.com/physicsdolphin/nv-uefi-unlocker) 把它移到了 UEFI。本文使用的 [ada-unlock](https://github.com/Duanyll/ada-unlock-uefi) 由 gpu-unlock-ada 与 nv-uefi-unlocker 精简合并而来，并加入了 [84634E1A607A](https://github.com/84634E1A607A/gpu-unlock-4090-48g-64g-bar1) 的 64G BAR1 构造。

BAR1 的上限也由同一类寄存器决定：AD102 使用 XVE 的 `CYA` 和 `CFG` 向系统报告 ReBAR 的可用档位。原厂 VBIOS 只声明到 32G；48G 卡使用的是为 48G 显存修改过的 VBIOS，其中 BAR1 的部分没有改动，因此和 24G 卡一样只有 32G。24G 卡上 32G 大于显存，static BAR1 原本就可以启用；48G 卡上 BAR1 小于显存，static BAR1 无法建立，下一节的 P2P mod 只能使用动态映射。把 `CYA` 写成 `0x30`、`CFG` 写成 `0x8000000a` 之后，ReBAR capability 会多出一个 64G 档位，条件重新成立，48G 卡也能直接使用全映射。这两个值由 `tensor-bar1` 这一份 payload 写入，计算解锁和 BAR1 扩容共用同一次事务。

整套事务为什么不能像 gpu-unlock-ada 那样放进 initramfs？如果只需要修改 `SS0`/`SS1`，内核模块足以完成这一事务：在同样的 BIOS 设置下，模块在 NVIDIA 驱动 probe 之前运行，此时显卡还没有被驱动接管，事务要求的冷卡状态仍然成立。BAR1 的扩容无法在模块中完成。开机时固件按照显卡当时报告的 ReBAR capability 为 BAR1 分配地址和上级桥窗口，Linux 默认沿用固件的分配，只有 `pci=realloc` 会在枚举阶段重做一次；这一次重分配发生在 initramfs 和任何驱动初始化之前。等到模块能够运行时，BAR1 已经按 32G 分配完毕；此时再让硬件报告 64G，只能依赖运行时的解绑（unbind）与上级桥窗口重建，而这条路径依赖具体的拓扑，需要按每台机器单独配置。能够在 Linux 分配之前修改 capability 的代码，只有启动 Linux 之前的那一段，也就是 EFI 应用。在 BAR1 这一侧，应用只修改硬件报告的上限和 ReBAR 的当前大小选择，不移动 BAR 地址，资源仍然由 Linux 的 `pci=realloc` 分配。

L40（`10de:26b5`）也可以使用同一套事务解锁，结果与 4090 不同。L40 的 BAR1 出厂就是 64G，只需要 `tensor` 这一份 payload；它的 `FMLA16`、`IMLA0`、`IMLA1` 三个速度选择熔丝是打开的，把 FP16→FP16、FP8→FP16 和 INT8 固定在半速，`SS0`/`SS1` 覆盖不到这几项，因此只能解锁 FP32 累加的那一组，与 L40S 在前述精度上还有差距。FLR 之后 L40 会把一部分速度选择字段恢复成熔丝值，应用需要在 FLR 后重写 `SS0`/`SS1`；此外，仓库中的 l40-fix 模块会在驱动加载后检查并重新应用这两个值。

#### 部署

BIOS 中需要以下设置：

| 设置 | 值 |
| --- | --- |
| Boot mode | UEFI，CSM 关闭 |
| Secure Boot | 关闭 |
| Above 4G Decoding | Enabled |
| Re-Size BAR Support | Enabled |
| GPU Option ROM | Disabled，所有 GPU 槽位都要关 |
| 主显示 / VGA Priority | 板载或 BMC |

GPU 的 Option ROM 必须在 POST 阶段关闭，否则显卡已经被它的 OpROM 初始化过，WPR2 已经建立，应用会记录 `claim: WPR2 is enabled` 并跳过这张卡。应用没有签名，因此 Secure Boot 也必须关闭。

构建应用需要从固定版本的 NVIDIA 驱动包中生成固件与 payload，仓库不包含这些二进制文件；`make dist` 会下载并校验哈希之后生成 ESP（EFI 系统分区）资产：

```bash
git clone https://github.com/Duanyll/ada-unlock-uefi.git
cd ada-unlock-uefi
make dist
./packaging/build-deb.sh
sudo apt install ./out/ada-unlock-uefi_0.1.0_amd64.deb
```

构建出的包包含专有 NVIDIA 固件，只应在本机或内部使用，不应上传到公开的软件源。

安装之后修改 `/etc/default/ada-unlock`，再执行 `sudo ada-unlockctl apply`：

```ini
ADA_UNLOCK_PAYLOAD="tensor-bar1"
ADA_UNLOCK_BAR1_REBAR64="true"
```

`apply` 会把应用和固件复制到 ESP，创建 `Ada Unlock` 启动项并置于 `BootOrder` 的首位，并在需要时写入 `pci=realloc` 的 GRUB 配置。应用必须先于 GRUB 执行，因此它使用独立的 UEFI 启动项。开机时它完成事务，再 chainload（链式加载）原来的 Debian bootloader。改用 `dist/` 手动安装时，可以把其中的内容直接复制到 ESP，再使用 `efibootmgr -c` 添加启动项，并在 cmdline 中添加 `pci=realloc`。

切换 payload 或 BAR1 设置都需要冷启动：完全断电十余秒后再上电，如果直接 `systemctl reboot` 可能留下 WPR2 而跳过解锁。单卡调试时可以使用 `ADA_UNLOCK_TARGETS` 指定 PCI 地址。冷启动时在 SOL 或 `/boot/efi/ada-unlock.log` 中应当看到每张卡一行 `unlocked`，最后是形如 `summary: 8 unlocked, 0 already, 0 failed, 8 present` 的汇总行。进入系统后检查 BAR1：

```bash
lspci -s 01:00.0 -vv | grep 'BAR 1:'          # current size: 64GB
nvidia-smi -q -d MEMORY | grep -A2 BAR1        # BAR1 Total: 65536 MiB
```

`pci=realloc` 的第一次分配可能失败并打印 `can't assign; no space`，随后重试会扩大上级桥窗口并完成分配，这是预期现象，以 `lspci` 和 `nvidia-smi` 的结果为准。双路 Ice Lake 的八卡机上，还要把 BIOS 的 `MMIO High Base` 设为 16T、`MMIO High Granularity Size` 设为 1024G，使每颗 CPU 下的 4 张 64G 卡（共 256G）落在同一个 1TB 的 MMIO 窗口内。

::: warning
这些修改直接作用于显卡的固件，参数填写错误可能导致显卡无法初始化。需要恢复原状时，在 `efibootmgr` 中切换回 `debian` 启动项、移除 `pci=realloc`，然后完全断电并重新上电。解锁状态不跨 12V 断电保持。
:::

### P2P Mod

GeForce 驱动不允许 GPU 之间直接进行 PCIe P2P 访问。在原版驱动下，`nvidia-smi topo -p2p r` 中的每一对卡都显示为 `CNS`（Chipset not supported），因此 NCCL 只能先将数据拷贝到系统内存，再从系统内存拷贝到另一张卡上（SHM）。这条路径在 EPYC Rome 上尤其缓慢，4 卡 all-reduce 的 busbw 只有 2.6–4.6 GB/s，而双路 Xeon Icelake 的 8 卡机虽然稍好，也只有 10–14 GB/s；打开 P2P 以后，单路 4 卡可以达到 25 GB/s，双路 8 卡则为 20.4 GB/s，完整的测试结果见 Tuning 一章。

#### BAR1 全映射

为 GeForce 解锁 P2P 的方法来自 [geohot（tinygrad）](https://github.com/tinygrad/open-gpu-kernel-modules)，其做法是修改开源的 `nvidia-open` 内核模块，使 4090 使用 GH100（Hopper）的 PCIe BAR1 P2P 路径。[aikitoria 的分支](https://github.com/aikitoria/open-gpu-kernel-modules)持续跟进新版本的驱动，支持 30、40、50 系显卡，也支持 NVLink 以及不同代的卡混插；harrychen 的 [RTX 5090 P2P 实践](https://harrychen.xyz/2026/03/22/enable-pcie-p2p-on-rtx-5090/)则讨论了 ACS、`NCCL_P2P_LEVEL` 等部署时会遇到的问题。本文的 P2P mod 基于 aikitoria 的 615.71.09 分支。

BAR1 是 GPU 在 PCIe 地址空间中开设的一个窗口，其他设备对这个窗口的读写就是对这张卡显存的读写。驱动启动时将整块显存原样映射进 BAR1（static BAR1），所以 BAR1 中的偏移 $x$ 就是显存中的偏移 $x$。P2P mod 在为对端显存填写页表时，将物理地址直接写成“对端 BAR1 的总线地址 + 显存偏移”，并将这段地址标记为系统内存，于是本卡对这段地址的读写请求会经 PCIe 送到对端的 BAR1，并落在对端显存的对应位置上。这一过程不需要修改 CUDA 和 NCCL，`cudaDeviceCanAccessPeer` 会直接返回 true；同一代的卡之间只需要替换内核模块，只有不同代的卡混插（例如 3090 搭配 5090）时才需要另外修改 libcuda。

这套方法要求 BAR1 不小于显存。24G 的 4090 有 32G 的 BAR1，5090 则是 32G 显存搭配 32G BAR1，都满足这一条件；而 48G 的 4090 仍然只有 32G 的 BAR1，无法容纳 48G 显存，因此 static BAR1 无法建立，驱动也就不会报告 P2P 能力。上一节的 tensor unlock 可以将 BAR1 扩大到 64G，使这一条件重新成立，此时 48G 卡可以直接使用全映射。

::: {.figure}
```{=latex}
\begin{tikzpicture}[
  font=\small,
  >={Stealth[length=2mm]},
  lbl/.style={font=\footnotesize, align=center},
  col/.style={draw, thick},
]
  % 纵向比例：0.09 cm 对应 1 GiB
  % ---------------- 左：BAR1 64G，static 全映射 ----------------
  \begin{scope}
    \fill[blue!12] (0,0) rectangle (1.4,4.32);
    \draw[col] (0,0) rectangle (1.4,5.76);
    \draw[dashed] (0,4.32) -- (1.4,4.32);
    \node[lbl] at (0.7,5.04) {空闲};
    \fill[blue!12] (3.4,0) rectangle (4.8,4.32);
    \draw[col] (3.4,0) rectangle (4.8,4.32);
    \foreach \y in {0.5,1.5,2.5,3.5}
      \draw[->, blue!60!black] (1.4,\y) -- (3.4,\y);
    \node[lbl, fill=white, inner sep=1pt] at (2.4,2.0) {偏移 $x$\\$\downarrow$\\偏移 $x$};
    \node[lbl, below] at (0.7,0) {BAR1 64G};
    \node[lbl, below] at (4.1,0) {显存 48G};
    \draw[->, thick] (-1.3,2.2) node[lbl, left] {对端 GPU\\经 PCIe\\读写} -- (0,2.2);
    \node[font=\small\bfseries] at (2.4,6.4) {static 全映射};
  \end{scope}
  % ---------------- 右：BAR1 32G，动态映射 ----------------
  \begin{scope}[xshift=9cm]
    \draw[col] (0,0) rectangle (1.4,2.88);
    \fill[orange!40] (0,0.3) rectangle (1.4,0.55);
    \fill[orange!40] (0,1.0) rectangle (1.4,1.3);
    \fill[orange!40] (0,1.8) rectangle (1.4,1.95);
    \draw[col] (0,0) rectangle (1.4,2.88);
    \draw[col] (3.4,0) rectangle (4.8,4.32);
    \fill[orange!40] (3.4,3.55) rectangle (4.8,3.8);
    \fill[orange!40] (3.4,0.9) rectangle (4.8,1.2);
    \fill[orange!40] (3.4,2.3) rectangle (4.8,2.45);
    \draw[col] (3.4,0) rectangle (4.8,4.32);
    \draw[dashed, red!70!black] (3.4,2.88) -- (4.8,2.88) node[lbl, right, red!70!black] {32G};
    \draw[->, orange!70!black] (1.4,0.42) -- (3.4,3.67);
    \draw[->, orange!70!black] (1.4,1.15) -- (3.4,1.05);
    \draw[->, orange!70!black] (1.4,1.87) -- (3.4,2.37);
    \node[lbl] at (2.2,5.1) {页表（GMMU）把窗口\\翻译到任意物理页};
    \node[lbl, below] at (0.7,0) {BAR1 32G};
    \node[lbl, below] at (4.1,0) {显存 48G};
    \draw[->, thick] (-1.3,1.1) node[lbl, left] {对端 GPU\\经 PCIe\\读写} -- (0,1.1);
    \node[font=\small\bfseries] at (2.4,6.4) {动态映射};
  \end{scope}
\end{tikzpicture}
```

两种 P2P 映射。左：BAR1 不小于显存时，整块显存按原偏移映射进 BAR1，对端按偏移直接读写。
右：32G BAR1 下的动态映射，只把对端要访问的分配映射进 BAR1，页表把窗口翻译到实际的物理页，32G 以上的显存也能访问。
:::

#### 部署

部署之前，需要在 BIOS 和系统中完成三项准备：

1. 在 BIOS 中打开 Above 4G Decoding 和 Resizable BAR。
2. 将 IOMMU 设置为 passthrough。在 Debian 上可以添加一个 GRUB 配置片段，Intel 平台需要将其中的 `amd_iommu=on` 换成 `intel_iommu=on`：

   ```bash
   echo 'GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT amd_iommu=on iommu=pt"' \
     > /etc/default/grub.d/99-p2p.cfg
   update-grub
   ```

3. 关闭 PCIe ACS。ACS 打开时，卡间的读写请求会先被转发到 CPU 的 root complex 再折返，此时数据仍然正确，NCCL 日志中也显示使用 P2P，但带宽只有 3–9 GB/s。ACS 可以由一个 systemd 服务在每次开机时清零所有 PCIe 设备的 ACS 控制寄存器来关闭，脚本放在 `/usr/local/sbin/disable-pcie-acs.sh`，并加上可执行权限：

   ```bash
   #!/bin/bash
   set -euo pipefail
   for bdf in $(lspci -D | cut -d' ' -f1); do
     if setpci -s "$bdf" ECAP_ACS+0x6.w >/dev/null 2>&1; then
       setpci -s "$bdf" ECAP_ACS+0x6.w=0000 || true
     fi
   done
   ```

   服务的定义写在 `/etc/systemd/system/disable-pcie-acs.service` 中，然后执行 `systemctl enable disable-pcie-acs`：

   ```ini
   [Unit]
   Description=Disable PCIe ACS for GPU P2P
   After=multi-user.target

   [Service]
   Type=oneshot
   ExecStart=/usr/local/sbin/disable-pcie-acs.sh
   RemainAfterExit=yes

   [Install]
   WantedBy=multi-user.target
   ```

::: warning
`iommu=pt` 取消了 IOMMU 的 DMA 隔离，因此不应在连接了不可信 PCIe 设备的机器上使用这一配置。[也许你真的会遇到试图挑战 IOMMU 的奇怪设备。](./2026-12-1-NFS-Saga.md#setup)
:::

在 Debian 13 上，驱动通过 NVIDIA 的 CUDA apt 源安装，并将内核模块替换为打过补丁的 DKMS 包：

```bash
wget https://developer.download.nvidia.com/compute/cuda/repos/debian13/x86_64/cuda-keyring_1.1-1_all.deb
dpkg -i cuda-keyring_1.1-1_all.deb
apt update
apt install linux-headers-amd64 build-essential dkms nvidia-driver-pinning-615

# 用户态必须和补丁版内核模块是同一个版本
cat > /etc/apt/preferences.d/00-nvidia-p2p-userspace <<'EOF'
Package: src:nvidia-graphics-drivers:any src:nvidia-kmod-open:any src:nvidia-open:any cuda-drivers*
Pin: version 615.71.09-2
Pin-Priority: 1001

Package: src:nvidia-modprobe src:nvidia-persistenced src:nvidia-settings src:nvidia-xconfig
Pin: version 615.71.09-2
Pin-Priority: 1001
EOF

wget -O nvidia-open-p2p-dkms.deb \
  https://github.com/Duanyll/open-gpu-kernel-modules/releases/download/v615.71.09-p2p-48g/nvidia-open-p2p-dkms_615.71.09-2%2Bvilla2_all.deb
apt install nvidia-driver-cuda ./nvidia-open-p2p-dkms.deb
reboot
```

- `nvidia-open-p2p-dkms` 替换官方的 `nvidia-kernel-open-dkms`，安装时由 DKMS 在本机编译，重启之后生效。BAR1 不小于显存时，它使用上文的全映射，否则使用下文的动态映射，所以两种情况使用同一个包。
- 请注意安装与 dkms 版本一致的用户态软件包。例如这个包要求用户态和 GSP 固件的版本恰好是 615.71.09-2，而 apt 源中已经有更新的 615.71.10，如果不设置 pin，apt 会选择新版的用户态，导致补丁包无法安装。Pin 文件的名字中不能包含版本号，因为 apt 会将文件名中点号之后的部分视为扩展名，并静默跳过扩展名不是 `.pref` 的文件。
- 590.48.01 和 595.71.05 版本的驱动中有两把锁会以相反的顺序获取，而这段代码只有在打开 P2P 之后才会执行，其后果是在高频启停 GPU 进程时，有可能导致驱动整体锁死：所有卡都无法使用，`nvidia-smi` 停留在 D 状态，只能重启机器。上游从 595.84 和 610.57.04 开始修复了这一问题，615 版本的 P2P mod 又消除了剩余的一处反序，因此本文的补丁以 615.71.09 为基础。
- 在其他发行版上，可以先安装 NVIDIA 官方的 615.71.09 驱动，再从 [`615.71.09-p2p-48g` 分支](https://github.com/Duanyll/open-gpu-kernel-modules/tree/615.71.09-p2p-48g)获取源码，并在源码目录中执行 `./install.sh`，它会卸载正在使用的模块，然后编译并安装补丁版本，重启之后生效。
- 只使用 P2P 时不需要修改 libcuda，GDR 则需要 patch libcuda，见下一节。

#### 验证

重启之后需要检查以下三处：

```bash
nvidia-smi topo -p2p r                      # 每一对卡都是 OK，不是 CNS
sudo lspci -vv | grep -c 'ACSCtl.*SrcValid+'  # 输出 0，ACS 已经全部关掉
grep -o 'iommu=pt' /proc/cmdline
```

在 BAR1 扩大到 64G 的机器上，`nvidia-smi -q -d MEMORY` 中的 BAR1 Total 为 65536 MiB，此时驱动使用全映射。由于 BAR1 Used 不计入全映射所占的空间，它只显示 1 MiB，这是正常的。

最后使用 CUDA samples 中的 `p2pBandwidthLatencyTest` 测量每一对卡之间的带宽和延迟，它在同一次运行中先后测量关闭和打开 P2P 两种情况，其中关闭 P2P 时数据经系统内存中转。

::: {.figure .l-page-outset}
![](/figures/3d3a643955cbeba69bc550b8da431fd2aebe5c55.plotly.json){height=560}

`p2pBandwidthLatencyTest` 的结果，上排 P2P 关，下排 P2P 开，菜单切换平台；对角线（卡内拷贝）不画。两台机器用的都是 32G BAR1 下的动态映射。
:::

```{.python .cell-code}
from plotly.subplots import make_subplots

mat = pd.read_csv(f"{DATA}/p2p/p2p_matrix.csv")
# 对角线是卡内拷贝（几百 GB/s），和卡间的数不在一个量级，不画
mat.loc[mat["row"] == mat["col"], "value"] = np.nan

platforms = list(dict.fromkeys(mat["platform"]))
# 指标 -> (单位, 色阶上限)；同一指标上下两格共用一个色阶，颜色深浅可以直接比
metrics = {"单向带宽": ("GB/s", 30), "双向带宽": ("GB/s", 55), "延迟": ("µs", 16)}
metric_titles = [f"{m}（{u}）" for m, (u, _) in metrics.items()]
states = ["关", "开"]
scale = [[i / (len(blogfig.SEQUENTIAL) - 1), c] for i, c in enumerate(blogfig.SEQUENTIAL)]


def p2p_draw(height):
    fig = make_subplots(
        rows=2, cols=3, shared_xaxes=True, shared_yaxes=True,
        column_titles=metric_titles, row_titles=[f"P2P {s}" for s in states],
        horizontal_spacing=0.03, vertical_spacing=0.05,
    )
    owner = []  # 每条 trace 属于哪个平台，菜单靠它切换
    for platform in platforms:
        for col, (metric, (unit, top)) in enumerate(metrics.items(), start=1):
            for row, state in enumerate(states, start=1):
                m = mat[(mat["platform"] == platform) & (mat["metric"] == metric) & (mat["p2p"] == state)]
                z = m.pivot(index="row", columns="col", values="value")
                fig.add_heatmap(
                    z=z.values, x=[f"GPU{i}" for i in z.columns], y=[f"GPU{i}" for i in z.index],
                    zmin=0, zmax=top, colorscale=scale, showscale=False,
                    texttemplate="%{z:.1f}", textfont={"size": 11}, xgap=1, ygap=1,
                    hovertemplate=f"%{{y}} 与 %{{x}}：%{{z:.2f}} {unit}<extra>{metric}，P2P {state}</extra>",
                    visible=platform == platforms[0], row=row, col=col,
                )
                owner.append(platform)
    buttons = [
        {"label": p, "method": "update", "args": [{"visible": [o == p for o in owner]}]}
        for p in platforms
    ]
    fig.update_layout(
        height=height,
        updatemenus=[{"buttons": buttons, "x": 0, "xanchor": "left", "y": 1.06, "yanchor": "bottom"}],
        margin={"t": 72, "r": 32},
    )
    fig.update_xaxes(showgrid=False, tickangle=0, tickfont={"size": 11})
    fig.update_yaxes(showgrid=False, autorange="reversed")
    return fig


blogfig.responsive((700, p2p_draw(560)), (0, blogfig.tabs(p2p_draw(560), metric_titles, height=760))).show()
```

在两个平台上，P2P 都将卡间延迟从 13–15 µs 降低到 1.1–1.3 µs，而带宽的提升则取决于平台：EPYC Rome 上经系统内存中转的拷贝很慢，P2P 使单向带宽从 17 GB/s 提高到 26 GB/s，双向带宽提高到 2.8 倍；双路 Xeon 上中转时的单向带宽已经有 22 GB/s，所以 P2P 主要提升的是双向带宽，从 30 GB/s 提高到 41 GB/s。

#### 32G BAR1 下的动态映射

BAR1 没有扩大到 64G 时，可以使用[前文](./2026-7-13-4090-48G-P2P.md)所述的动态映射：只将对端需要访问的分配映射进 BAR1，再由页表翻译到它实际所在的物理页，因此 32G 以上的显存同样可以访问。上文的 DKMS 包中同时包含了这一实现，其带宽与全映射相同。它的主要限制是只有 cuMem 的 peer access 能够使用全部 48G 显存，而 NCCL 2.19、PyTorch 2.8 以后的版本默认使用这条路径（日志中显示为 `via P2P/CUMEM`）；使用 `cudaDeviceEnablePeerAccess` 旧接口的程序只能使用 31.75 GiB 显存。其原理和其他限制见前文。

### GDR Mod

GDR（GPUDirect RDMA）让网卡直接对显存发起 DMA，跨机的 all-reduce 不必先经过系统内存。P2P 解锁解决的是 GPU 之间的访问，GDR 则是 GPU 与网卡之间的 P2P；内核侧的 dma-buf 导出已经由 P2P mod 使用的 open kernel module 提供，其余限制位于用户态的 `libcuda` 中。

在 libcuda 未应用补丁的 GeForce 上，`cuDeviceGetAttribute` 查询 `DMA_BUF_SUPPORTED`、`GPU_DIRECT_RDMA_SUPPORTED` 和 `GPU_DIRECT_RDMA_WITH_CUDA_VMM_SUPPORTED` 都返回 0，`cuMemGetHandleForAddressRange` 直接返回 `CUDA_ERROR_NOT_SUPPORTED`（801）。[Harry Chen 的 5090 GDR 实践](https://harrychen.xyz/2026/05/20/enable-gpudirect-rdma-on-rtx-5090/)把问题定位到了 `libcuda` 的私有 device 结构：其中有一个 capability 字节，bit `0x20` 表示 dma-buf 与 GDR 可用，GeForce 在初始化时不会设置这一位。在 590.48.01 上，把初始化指令 `or $0x40, %edx` 改为 `or $0x60, %edx` 即可，整个补丁只修改一个字节；它只修改初始化时写入的 capability 位，属性查询和内核检查保持原逻辑，这一位补上后就会通过。

上述分析针对 590.48.01，本文的 P2P mod 则基于 615.71.09。615 中这个字段从 `+0x5f14` 移到了 `+0x8f1c`，初始化代码也由一份变为三份：独立的一份，以及 `cuInit` 中为第一张卡和其余卡各内联的一份；每份另有一个从原始寄存器重新赋值的备用分支。因此每份需要修改两处 OR 立即数，`0x40` → `0x60`、`0xc0` → `0xe0`，一共六处；其他 capability 位和全局的 GDR 检查保持不变。补丁脚本在 [Duanyll/open-gpu-kernel-modules](https://github.com/Duanyll/open-gpu-kernel-modules) 的 `patch-libcuda-p2p.py` 中，`--patch gdr` 只应用 GDR 部分，`--patch all` 连同跨代 P2P 一起应用：

```bash
sudo ./patch-libcuda-p2p.py /usr/lib/x86_64-linux-gnu/libcuda.so.1 --patch gdr
```

容器内的 `libcuda` 由 nvidia-container-toolkit 从宿主机挂载，因此只需要在宿主机上应用补丁，容器镜像保持原样。例外是镜像中自带的 CUDA 兼容包（`cuda-compat-*`）或者 `LD_LIBRARY_PATH`：它们会优先加载另一份 `libcuda`，此时需要多加注意。

GDR 的另一端是网卡。[以前的教程](./2026-1-19-NFS-Over-RDMA.md)介绍的是 Ubuntu 22.04 和 PVE 上的 RoCEv2 配置，其中交换机上的 `roce`、DCBX、`show_gids` 和 `ib_write_bw` 测速都可以直接照做；而计算节点换成 Debian 13 以后，有三处不同：网卡使用主线驱动，旧文中设置 RoCE 流量优先级的两条命令失效，并且网卡默认的 trust 模式与交换机不一致，导致 RoCE 流量没有进入无损队列。下文只讨论这三处不同。硬件为 ConnectX-5（HPE 版 CX555A）和 SN2700 交换机，内核为 Debian 13 自带的 6.12。

交换机一侧的配置与旧文相同，即在 Onyx 上执行一次 `roce`。这条命令将端口设置为 trust L3，按照 IP 头中的 DSCP 分类：DSCP 24–31 进入 priority 3，这一档打开 PFC 并使用无损缓冲；队列超过 150 KB 时开始打 ECN 标记；CNP 使用 priority 6，严格优先。主机一侧需要做的，就是让 RoCE 流量与这套配置相匹配。

#### 驱动

Debian 13 内核中的主线驱动 `mlx5_core` 和 `mlx5_ib` 已经足够，既不需要 DOCA OFED（原名 MLNX_OFED，较早的教程大多使用这个名字）的内核模块，也不需要 `nvidia-peermem`，因为 GDR 使用的是 dma-buf：NVIDIA 驱动将显存导出为 dma-buf，再由网卡驱动直接注册。这条路径的要求是：

- NVIDIA 的 open kernel module，P2P mod 本身就基于它；
- 5.12 以上的内核，并且打开 `CONFIG_DMA_SHARED_BUFFER`，Debian 13 默认即为 `=y`；
- CUDA 11.7 以上。

Debian 13 的 6.12 内核没有打开 `CONFIG_PCI_P2PDMA`，但这一选项用于 GPUDirect Storage（NVMe 直接读写显存），与 GDR 无关。下面两行命令可以确认内核和驱动都提供了 dma-buf 的接口：

```bash
grep -w ib_umem_dmabuf_get /proc/kallsyms   # 内核 RDMA 子系统这一侧
grep -c nv_dma_buf /proc/kallsyms           # NVIDIA 驱动这一侧，不是 0 就行
```

DOCA 只需要安装用户态工具。由于 `doca-networking` 这个元包会将 DKMS 内核模块一并引入，这里直接列出需要的包：

```bash
DOCA_URL=https://linux.mellanox.com/public/repo/doca/3.3.0/debian13/x86_64
curl -fsSL https://linux.mellanox.com/public/repo/doca/GPG-KEY-Mellanox.pub \
  | gpg --dearmor > /usr/share/keyrings/mellanox-doca.gpg
echo "deb [signed-by=/usr/share/keyrings/mellanox-doca.gpg] $DOCA_URL/ ./" \
  > /etc/apt/sources.list.d/doca.list
apt update
apt install mft mft-mlx5 kernel-mft-dkms mlnx-tools rdma-core ibverbs-utils \
  infiniband-diags rdmacm-utils perftest
```

其中 `mlnx-tools` 提供 `mlnx_qos` 和 `show_gids`；`kernel-mft-dkms` 是 `mst`、`mlxconfig` 和 `flint` 所使用的小型模块，与网卡驱动不冲突；DOCA 附带的 `perftest` 支持 `--use_cuda_dmabuf`，下文测试 GDR 时需要使用。`mlnx-ofed-kernel-utils` 同样不应安装，因为它的 systemd 服务会将 `dhcpcd` 纳入自己的 cgroup，服务退出时 `dhcpcd` 也随之被终止，使用 DHCP 的网口就会丢失地址。

固件版本可以用 `flint -d /dev/mst/mt4119_pciconf0 q` 查看。本文的集群中同时存在 16.35.4030 和 16.35.8002 两个版本，GDR 都能正常工作，所以不必特意升级。

#### 固件参数

CX555A 是 VPI 卡，端口既可以工作在 InfiniBand 模式，也可以工作在以太网模式。除了旧文中打开 DCBX 的三项参数之外，还需要确认端口工作在以太网模式（`LINK_TYPE_P1=2`）：

```bash
mst start
dev=/dev/mst/mt4119_pciconf0
mlxconfig -d $dev q LINK_TYPE_P1 LLDP_NB_DCBX_P1 LLDP_NB_TX_MODE_P1 LLDP_NB_RX_MODE_P1
mlxconfig -d $dev s LINK_TYPE_P1=2 LLDP_NB_DCBX_P1=1 LLDP_NB_TX_MODE_P1=2 LLDP_NB_RX_MODE_P1=2
```

参数的值应当写成数字，因为 `ETH`、`TRUE` 这样的名字会随固件版本变化。`mlxconfig s` 无论值是否改变，都会回答 Done 并要求重启，所以批量配置时应当先用 `q` 查看 Next Boot 一栏，只修改确实需要改动的卡。

#### 网口和地址

Debian 13 默认使用 ifupdown 管理网络。网口名按照 PCI 地址固定，这样在网卡损坏、更换到同一个槽位时也不需要修改规则。`/etc/udev/rules.d/70-persistent-net.rules`：

```
SUBSYSTEM=="net", ACTION=="add", KERNELS=="0000:82:00.0", NAME="mce0"
```

`/etc/network/interfaces.d/mce0`：

```
auto mce0
iface mce0 inet static
    address 10.0.0.11/24
    mtu 9000
```

#### Trust DSCP

这一步在 Debian 13 上最容易遗漏。网卡固件可以通过 DCBX 从交换机学到 PFC 和 ETS 的配置，所以 `mlnx_qos -i mce0` 中 priority 3 的 PFC 已经打开；但 trust 模式无法通过 DCBX 学到，在主线驱动下默认为 `pcp`，即按照 VLAN 头中的优先级分类。由于交换机按照 DSCP 分类，而链路上又没有 VLAN，所有 RoCE 流量都会落入 priority 0 的有损队列，`ethtool -S mce0` 中的 `tx_prio3_packets` 始终为 0。旧文在 Ubuntu 上的输出中 trust 已经是 `dscp`，而在 Debian 13 上需要手动设置。

旧文 if-up 脚本中的前两条命令在主线驱动上不起作用：`/sys/class/infiniband/mlx5_0/tc/` 这个目录只有 OFED 的内核模块才会提供，`cma_roce_tos` 则会报告 `rdma_cm` 不支持 configfs。因此改用 `mlnx_qos`，并写入 `/etc/network/if-up.d/mlnx-roce-qos`：

```bash
#!/bin/bash
case "$IFACE" in
    mce0)
        mlnx_qos -i "$IFACE" --trust dscp
        sysctl -w net.ipv4.tcp_ecn=1
        ;;
esac
```

加上可执行权限之后，网口每次 up 时都会执行这个脚本。第一次配置时不需要重启网口，手动执行一遍 `mlnx_qos -i mce0 --trust dscp` 即可生效，并且链路不会中断。`tcp_ecn` 一行作用于 TCP 流量，与 RoCE 无关。

Trust DSCP 只决定网卡按照 DSCP 分类，而 DSCP 的取值由应用决定。NCCL 默认的 traffic class 是 0，即 DSCP 0，所以其流量仍然会进入 priority 0。要让 NCCL 的流量进入无损队列，需要设置：

```bash
export NCCL_IB_TC=106
```

106 的二进制表示为 `011010 10`，其中高 6 位是 DSCP 26，落在 24–31 之间，因此映射到 priority 3；低 2 位 `10` 是 ECT(0)，表示交换机可以为这个包打上 ECN 标记。

在两台机器之间互相收发时，流量是否进入无损队列对带宽没有影响，下文达到 100G 线速的结果都是在 priority 0 上测得的。PFC 所应对的是多台机器同时向同一个端口发送、导致交换机缓冲区溢出的情况，因此可以在机器数量增加之后再打开。

#### RoCE v2 和 GID

`show_gids` 的用法见旧文，只需要确认其中有一行的 VER 为 v2，并且带有 IPv4 地址。从 NCCL 2.21 开始，在没有设置 `NCCL_IB_GID_INDEX` 时，NCCL 会自动选择 RoCE v2、IPv4 的 GID（`NCCL_IB_ROCE_VERSION_NUM` 默认为 2，`NCCL_IB_ADDR_FAMILY` 默认为 `AF_INET`），所以不再需要手动查询 index。

#### 验证

首先检查 QoS 状态，`DCBX mode`、trust 和 priority 3 的 PFC 三处都正确，说明配置已经完整：

```
$ mlnx_qos -i mce0
DCBX mode: Firmware controlled
Priority trust state: dscp
dscp2prio mapping:
        ...
        prio:3 dscp:31,30,29,28,27,26,25,24,
        ...
PFC configuration:
        priority    0   1   2   3   4   5   6   7
        enabled     0   0   0   1   0   0   0   0
```

然后运行一次带有 `NCCL_IB_TC=106` 的跨机 NCCL 测试，检查流量是否确实进入了 priority 3：

```bash
ethtool -S mce0 | grep -E 'prio3_(bytes|packets|discards|pause)|ecn_mark'
```

`rx_prio3_bytes` 和 `tx_prio3_bytes` 应当与这次测试的流量相当，`rx_prio3_discards` 则应当保持为 0。

最后使用 `ib_write_bw` 测量带宽。主机内存之间的测量方法与旧文相同，结果应当接近 98 Gb/s；测量 GDR 时需要加上 `--use_cuda` 和 `--use_cuda_dmabuf`，使网卡直接读写显存：

```bash
# 一台
ib_write_bw -d mlx5_0 -R -s 8388608 -D 8 --report_gbits --use_cuda=1 --use_cuda_dmabuf
# 另一台
ib_write_bw -d mlx5_0 -R -s 8388608 -D 8 --report_gbits --use_cuda=1 --use_cuda_dmabuf 对端IP
```

`--use_cuda` 所选择的卡需要与网卡挂在同一个 PCIe host bridge 下，也就是 `nvidia-smi topo -m` 中到网卡的连接为 PHB 的那张卡，此时带宽可以达到 93 Gb/s；换成其他的卡则会明显变慢，原因见 Tuning 一章中「Rome 的象限」一节。如果出现 `DMA-BUF is not supported on this GPU` 的报错，说明加载的仍然是没有打补丁的 libcuda。

## Tuning

本章讨论如何调整用户代码以获得上述硬件和驱动修改的收益，并用测量数据说明每一处改动的效果。文中的图都可以交互：将鼠标移到图上可以查看数值，点击图例可以开关对应的曲线。

### Tensor Unlock

解锁所提高的是 tensor core 每个周期能够发射的运算量，而实际的吞吐还取决于另外三个因素：kernel 能否为翻倍的发射率供给足够的数据，功耗墙允许 GPU 运行在多高的频率，以及负载本身是否受计算能力的限制。引言中公开测试的 1.1–1.2 倍，是 cuBLAS 为半速 GeForce 调优的默认 kernel 在解锁卡上的加速比；换用大 tile 的 kernel，并让卡运行在 450 W 的功耗墙上之后，GEMM 的加速比达到 1.58 倍。

本节的数据主要来自 24G 4090（AD102，128 SM，驱动 590.48.01，CUDA 13.1），在解锁前后各冷启动一次并分别测量。测试程序直接调用 cuBLASLt 和 NVML，每个点预热 3 s、测量 5 s，功耗取 NVML 能量计数器的差分，频率取每 50 ms 采样一次的平均值；风扇转速固定为 100%，核心温度不超过 60 °C，因此没有发生热降频。下文的“原厂”指解锁之前，“解锁”指解锁之后；精度写成“输入→累加”的形式，例如 BF16→FP32 表示 BF16 输入、FP32 累加，这也是 PyTorch 的 BF16 matmul 所使用的精度。

#### 发射速率

首先单独考察 tensor core 每个周期能够发射的运算量。测试 kernel 在寄存器中反复执行 `mma.sync`，既不读写显存，也不访问 shared memory；SM 频率用 `nvidia-smi -lgc` 锁定在 1200–2700 MHz 之间的几档，吞吐则换算成每个 SM 每个周期的 flop。在同样的条件下再运行 8192³ 的 GEMM，kernel 使用在 cuBLASLt 中穷举得到的最快 kernel。

::: {.figure}
![](/figures/bd0ddaf0e01f3e599534c1de1c367b4652edf16f.plotly.json){height=360}

每个 SM 每个周期的 tensor 运算量，取 1200–2700 MHz 各档锁频的平均值（mma 测试没有跑 TF32 和 FP16→FP16）。
:::

```{.python .cell-code}
issue = pd.read_csv(f"{DATA}/gemm/issue-rate.csv")

tests = {"mma": "mma.sync，只在寄存器里算", "gemm": "8192³ GEMM，最优 kernel"}
orders = {t: [p for p in GEMM_PRECISIONS if p in set(issue[issue.test == t].precision)] for t in tests}


def issue_draw(height):
    fig = make_subplots(
        rows=1, cols=2, shared_yaxes=True, subplot_titles=list(tests.values()),
        column_widths=[len(orders["mma"]), len(orders["gemm"])], horizontal_spacing=0.04,
    )
    for col, test in enumerate(tests, start=1):
        for state, name in GEMM_STATE.items():
            part = issue[(issue.test == test) & (issue.state == state)].set_index("precision").reindex(orders[test])
            fig.add_bar(
                x=part.index, y=part.flop_clk_sm, name=name, legendgroup=state, showlegend=col == 1,
                marker_color=GEMM_STATE_COLOR[state],
                hovertemplate="%{x}，" + name + "：%{y:.0f} flop<extra></extra>",
                row=1, col=col,
            )
    fig.update_yaxes(title="每 SM 每周期 flop", row=1, col=1)
    fig.update_layout(height=height, barmode="group", bargap=0.25, legend={"y": 1.12}, margin={"t": 64})
    return fig


blogfig.responsive((480, issue_draw(360)), (0, blogfig.tabs(issue_draw(360), list(tests.values()), height=400))).show()
```

解锁使所有 FP32 累加的路径都翻倍：BF16→FP32 和 FP16→FP32 从 512 提高到 1024，FP8→FP32 从 1024 提高到 2048，TF32 的 GEMM 从 253 提高到 496；而 FP16→FP16 和 INT8 在 GeForce 上本来就是全速，解锁前后没有变化，正好可以作为对照组。解锁后的每周期吞吐与 RTX 6000 Ada 相同：6000 Ada 的 BF16 规格为 364.2 TFLOPS，除以 142 个 SM 和 2505 MHz 的 boost 频率，恰好是每 SM 每周期 1024 flop。在锁频的条件下，BF16→FP32 GEMM 的最优 kernel 可以达到 mma 上限的 97%。

GEMM 的持续吞吐是每周期运算量与 SM 频率的乘积，解锁使前者的上限翻倍，而后者在 GPU 触及功耗墙时由功耗决定。450 W 下，原厂卡运行 BF16 GEMM 时已经处于 2790 MHz 的最高频率，功耗为 438 W，尚未触及功耗墙；解锁之后，在同样 450 W 的功耗墙下，频率只能达到 2220 MHz，因此吞吐从 180 TFLOPS 提高到 283 TFLOPS，即 1.58 倍。功耗墙的影响将在后文单独分析，下面首先讨论每周期运算量能否达到翻倍后的上限，这取决于 kernel 的选择。

#### cuBLAS 的默认 kernel

引言中提到的 1.1–1.2 倍，可以通过调用库函数的默认路径复现。下表是 450 W、8192³ 下的持续吞吐，其中“`cublasGemmEx` 默认”指不指定算法、直接调用 `cublasGemmEx`，并且矩阵按照 PyTorch 张量的方式以行优先存放；“cuBLASLt 默认”指 cuBLASLt heuristic 返回的第一个 kernel；“穷举最优”则是将 cuBLASLt 中可用的 kernel 全部测试一遍（algo × tile × stage × swizzle，不拆分 K），取持续运行 2 s 时最快的一个。

::: l-body-outset

| 450 W，TFLOPS | 原厂 | 解锁 | 加速比 |
| --- | ---: | ---: | ---: |
| BF16→FP32，穷举最优 | 180 | 283 | **1.58×** |
| BF16→FP32，`cublasGemmEx` 默认 | 166 | 188 | 1.13× |
| FP16→FP32，穷举最优 | 178 | 265 | **1.49×** |
| FP16→FP32，`cublasGemmEx` 默认 | 160 | 174 | 1.09× |
| TF32，穷举最优 | 89 | 132 | **1.48×** |
| TF32，`cublasGemmEx` 默认 | 89 | 136 | 1.53× |
| FP8→FP32，穷举最优 | 335 | 450 | **1.34×** |
| FP8→FP32，cuBLASLt 默认 | 290 | 289 | 1.00× |

:::

BF16→FP32 使用默认路径时只快 1.13 倍，而换用穷举得到的 kernel 之后可以达到 1.58 倍；FP8 的默认 kernel 在解锁前后的吞吐完全相同。TF32 是一个例外，其默认选择的恰好是最优的 256×128 kernel，所以默认路径同样有 1.53 倍的加速比。

默认的选择之所以不准确，是因为原厂卡的 FP32 累加被限制在半速，各种尺寸的 kernel 都处于同一个上限之下，选择哪一个差别不大。下图是穷举时每个 kernel 的吞吐，横轴为原厂，纵轴为解锁。

::: {.figure .l-screen-inset}
![](/figures/f69840b50f733dc2dba97ac0c81a95c522ac8132.plotly.json){height=400}

穷举 cuBLASLt kernel 的结果，每格一种精度，每个点是一个 kernel，450 W 下各连续跑约 0.25 s。横轴是原厂，纵轴是解锁，灰色虚线是解锁前后相等和翻倍。
菱形和星号是穷举最优 kernel 与 cuBLAS 默认 kernel 的 5 s 持续实测。鼠标移到点上可以看 tile、stage 和 swizzle。
:::

```{.python .cell-code}
import math

kernels = pd.read_csv(f"{DATA}/gemm/kernels.csv")
sustained = pd.read_csv(f"{DATA}/gemm/sustained-450.csv")


def tile_class(tile: str) -> str:
    if tile == "UNDEF":
        return "tile 未标注"
    m, n = map(int, tile.split("x"))
    return {32768: "256×128", 16384: "128×128", 8192: "128×64"}.get(m * n, "64×64 及以下")


kernels["class"] = kernels.tile.map(tile_class)
classes = ["256×128", "128×128", "128×64", "64×64 及以下", "tile 未标注"]
class_color = dict(zip(classes, blogfig.COLORWAY))
kn_titles = [p if p != "INT8" else "INT8（TOPS）" for p in GEMM_PRECISIONS]


def kn_draw(cols, height):
    """cols 列的版式：一行 6 格，或者 2 行 3 格。"""
    rows = math.ceil(len(GEMM_PRECISIONS) / cols)
    fig = make_subplots(rows=rows, cols=cols, subplot_titles=kn_titles,
                        horizontal_spacing=0.035 if cols > 3 else 0.07, vertical_spacing=0.14)
    shown = set()
    for i, prec in enumerate(GEMM_PRECISIONS):
        row, col = i // cols + 1, i % cols + 1
        part = kernels[kernels.precision == prec]
        top = max(part.off.max(), part.on.max()) * 1.08
        for k in (1, 2):
            fig.add_scatter(
                x=[0, top], y=[0, k * top], mode="lines", line={"color": GEMM_GUIDE, "width": 1, "dash": "dot"},
                hoverinfo="skip", showlegend=False, row=row, col=col,
            )
        for cls in classes:
            sub = part[part["class"] == cls]
            if sub.empty:
                continue
            fig.add_scatter(
                x=sub.off, y=sub.on, mode="markers", name="tile " + cls if cls[0].isdigit() else cls,
                legendgroup=cls, showlegend=cls not in shown,
                marker={"color": class_color[cls], "size": 6, "opacity": 0.75},
                customdata=sub[["algo_id", "tile", "stages", "swizzle"]],
                hovertemplate=prec + "，algo %{customdata[0]}，tile %{customdata[1]}，stages %{customdata[2]}，"
                "swizzle %{customdata[3]}<br>原厂 %{x:.0f}，解锁 %{y:.0f}<extra></extra>",
                row=row, col=col,
            )
            shown.add(cls)
        s = sustained[sustained.precision == prec].pivot(index="kernel", columns="state", values="tflops")
        meta = sustained[(sustained.precision == prec) & (sustained.state == "on")].set_index("kernel")
        for kernel, symbol, color, name in (
            ("best", "diamond", blogfig.COLORWAY[6], "穷举最优，持续 5 s"),
            ("default", "star", blogfig.COLORWAY[7], "cuBLAS 默认，持续 5 s"),
        ):
            if kernel not in s.index:
                continue
            m = meta.loc[kernel]
            fig.add_scatter(
                x=[s.loc[kernel, "off"]], y=[s.loc[kernel, "on"]], mode="markers", name=name,
                legendgroup=kernel, showlegend=kernel not in shown,
                marker={"symbol": symbol, "size": 13, "color": color},
                hovertemplate=f"{prec}，{name}<br>tile {m.tile}，stages {m.stages}，split-K {m.splitk}"
                "<br>原厂 %{x:.0f}，解锁 %{y:.0f}<extra></extra>",
                row=row, col=col,
            )
            shown.add(kernel)
        fig.update_xaxes(range=[0, top], row=row, col=col)
        fig.update_yaxes(range=[0, top], row=row, col=col)
    fig.update_yaxes(title="解锁（TFLOPS）", col=1)
    fig.add_annotation(text="原厂（TFLOPS）", x=0.5, xref="paper", y=0, yref="paper", yanchor="top", yshift=-28,
                       showarrow=False)
    fig.update_layout(height=height, legend={"y": 1.06 if rows > 1 else 1.1}, margin={"t": 72, "b": 64})
    return fig


blogfig.responsive(
    (1100, kn_draw(6, 400)),
    (560, kn_draw(3, 700)),
    (0, blogfig.tabs(kn_draw(6, 400), kn_titles, height=620)),
).show()
```

在原厂卡上，124 个 BF16→FP32 kernel 中有 33 个落在最快值的 5% 以内，而解锁之后只剩下 5 个，其中 4 个使用 256×128 或 128×256 的 tile。cuBLAS 的 heuristic 是按照半速的 GeForce 调优的，BF16→FP32 默认选择 64×128 的 tile 加上 split-K，FP16→FP32 选择 128×64，FP8 则选择 64×64。

使用小 tile 时，每次运算需要从 L2 读取更多的数据。半速时 L2 的带宽尚且足够，而 tensor 吞吐翻倍之后，L2 会首先达到上限。将频率锁定在 1800 MHz，用 Nsight Compute 分析解锁后的两个 BF16 kernel，可以看到：

- 默认的 `ampere_bf16_s1688gemm_bf16_64x128_sliced1x2_ldg8_f2f_tn`：L2 吞吐为 93%，SM 吞吐只有 65%，stall 主要来自等待访存（long scoreboard）和 barrier。
- 穷举得到的 CUTLASS 256×128 kernel（73.7 KB shared memory）：SM 吞吐为 97.8%，L2 只用了 70%，stall 主要来自等待 tensor 管线（math pipe throttle），即 kernel 受 tensor core 计算能力的限制。

频率越高，默认 kernel 每个周期完成的运算就越少：

::: {.figure .l-page}
![](/figures/b2efc597b8e40a0148bb88b048bbec4a42bc0414.plotly.json){height=400}

锁频下每 SM 每周期的运算量，每格一种精度，比较 mma 的上限、穷举最优 kernel 和 cuBLAS 默认 kernel。
:::

```{.python .cell-code}
clk = pd.read_csv(f"{DATA}/gemm/clock-efficiency.csv")
precs = ["BF16→FP32", "FP16→FP32", "FP8→FP32"]


def clk_draw(height):
    fig = make_subplots(rows=1, cols=3, subplot_titles=precs, horizontal_spacing=0.06)
    for col, prec in enumerate(precs, start=1):
        for kernel in ("mma", "best", "default"):
            for state, sname in GEMM_STATE.items():
                part = clk[(clk.precision == prec) & (clk.kernel == kernel) & (clk.state == state)].sort_values("lgc")
                name = f"{sname}，{GEMM_KERNEL[kernel]}"
                fig.add_scatter(
                    x=part.lgc, y=part.flop_clk_sm, mode="lines+markers", name=name,
                    legendgroup=name, showlegend=col == 1,
                    line={"color": GEMM_STATE_COLOR[state], "dash": GEMM_KERNEL_DASH[kernel]},
                    marker={"size": 6},
                    hovertemplate=name + "，%{x} MHz：%{y:.0f} flop<extra></extra>",
                    row=1, col=col,
                )
        fig.update_yaxes(rangemode="tozero", row=1, col=col)
    fig.update_xaxes(title="锁定的 SM 频率（MHz）", dtick=500)
    fig.update_yaxes(title="每 SM 每周期 flop", row=1, col=1)
    fig.update_layout(height=height, legend={"y": 1.14}, margin={"t": 80})
    return fig


blogfig.responsive((600, clk_draw(400)), (0, blogfig.tabs(clk_draw(400), precs, height=560))).show()
```

解锁之后，BF16→FP32 的默认 kernel 在 1200 MHz 时每周期完成 789 flop，到 2700 MHz 时只剩 604 flop，不到满速 1024 flop 的六成；FP16→FP32 的默认 kernel 同样从 779 flop 降到 565 flop。而在原厂卡上，这些 kernel 和最优 kernel 都贴近 512 flop 的上限，所以按照半速调优的 heuristic 无法发现这一问题。因此，获得解锁收益的前提是使用大 tile 的 kernel，在 PyTorch 中的做法见下文「使用 torch.compile 替换 cuBLAS 的默认 kernel」一节。

#### 功耗墙

解锁之后，tensor 发射不再是瓶颈，所有精度在 450 W 下都会触及功耗墙。下图是各种精度的持续吞吐随功耗墙的变化：

::: {.figure .l-screen-inset}
![](/figures/684c274b60b92a65a632f47ad5d8452ff82db712.plotly.json){height=420}

8192³ GEMM 的持续吞吐随功耗墙的变化，每格一种精度。
空心菱形是原厂 4090 的规格峰值，按 boost 频率计算；圆点和方块是 RTX 6000 Ada 和 RTX 5090 的公开实测，鼠标移上去可以看出处。
:::

```{.python .cell-code}
pl = pd.read_csv(f"{DATA}/gemm/power-limit.csv")
ref = pd.read_csv(f"{DATA}/gemm/reference.csv")
# 规格峰值只画原厂 4090 的，6000 Ada 和 5090 的规格离各自的实测太远
ref = ref[(ref.kind == "measured") | (ref.card == "RTX 4090")]

card_color = {"RTX 4090": blogfig.COLORWAY[0], "RTX 6000 Ada": blogfig.COLORWAY[2], "RTX 5090": blogfig.COLORWAY[6]}
pl_titles = [p if p != "INT8" else "INT8（TOPS）" for p in GEMM_PRECISIONS]


def pl_draw(cols, height):
    """cols 列的版式：一行 6 格，或者 2 行 3 格。"""
    rows = math.ceil(len(GEMM_PRECISIONS) / cols)
    fig = make_subplots(rows=rows, cols=cols, subplot_titles=pl_titles,
                        horizontal_spacing=0.035 if cols > 3 else 0.06, vertical_spacing=0.16)
    shown = set()

    def trace(name, i, **kwargs):
        fig.add_scatter(name=name, legendgroup=name, showlegend=name not in shown,
                        row=i // cols + 1, col=i % cols + 1, **kwargs)
        shown.add(name)

    for i, prec in enumerate(GEMM_PRECISIONS):
        unit = "TOPS" if prec == "INT8" else "TFLOPS"
        for kernel in ("best", "default"):
            for state, sname in GEMM_STATE.items():
                part = pl[(pl.precision == prec) & (pl.kernel == kernel) & (pl.state == state)]
                if part.empty:
                    continue
                name = f"{sname} 4090，{GEMM_KERNEL[kernel]}"
                trace(
                    name, i, x=part.pl, y=part.tflops, mode="lines+markers", marker={"size": 5},
                    line={"color": GEMM_STATE_COLOR[state], "dash": GEMM_KERNEL_DASH[kernel]},
                    customdata=part[["sm_mhz", "power_w", "tile"]],
                    hovertemplate=f"{prec}，{name}<br>功耗墙 %{{x}} W：%{{y:.0f}} {unit}<br>"
                    "实测 %{customdata[1]:.0f} W，%{customdata[0]} MHz<br>tile %{customdata[2]}<extra></extra>",
                )
        for _, r in ref[ref.precision == prec].iterrows():
            if r.kind == "spec":
                name, symbol = "原厂 4090 规格", "diamond-open"
                detail = f"{r.tflops:.0f} {unit}，数据手册峰值，按 boost 频率计算<br>{r.source}"
            else:
                name = f"{r.card} 实测，{GEMM_KERNEL[r.kernel]}"
                symbol = "circle" if r.kernel == "default" else "square"
                span = f"{r.lo:.0f}–{r.hi:.0f}" if r.hi - r.lo >= 1 else f"{r.tflops:.0f}"
                detail = f"{span} {unit}<br>{r.source}"
            trace(
                name, i, x=[r.pl], y=[r.tflops], mode="markers",
                marker={"symbol": symbol, "size": 11 if r.kind == "spec" else 9, "color": card_color[r.card],
                        "line": {"width": 2, "color": card_color[r.card]}},
                hovertemplate=f"{prec}，{name}<br>功耗墙 {r.pl} W<br>{detail}<extra></extra>",
            )
    fig.update_yaxes(rangemode="tozero")
    fig.update_xaxes(range=[120, 610], dtick=100)
    fig.update_yaxes(title="持续吞吐（TFLOPS）", col=1)
    fig.add_annotation(text="功耗墙（W）", x=0.5, xref="paper", y=0, yref="paper", yanchor="top", yshift=-28,
                       showarrow=False)
    fig.update_layout(height=height, legend={"y": 1.06 if rows > 1 else 1.1}, margin={"t": 72, "b": 64})
    return fig


blogfig.responsive(
    (1100, pl_draw(6, 420)),
    (560, pl_draw(3, 680)),
    (0, blogfig.tabs(pl_draw(6, 420), pl_titles, height=620)),
).show()
```

解锁卡的吞吐随功耗线性增长，直到 450 W 都没有出现拐点：BF16→FP32 从 150 W 时的 73 TFLOPS 增长到 450 W 时的 283 TFLOPS，对实测功耗作线性拟合的 R² = 0.999，斜率为每瓦 0.73 TFLOPS。原厂卡则在 300 W 时就已经达到 158 TFLOPS，再增加 150 W 的功耗只能多出 22 TFLOPS，所以解锁卡在 300 W 下的 BF16 吞吐（177 TFLOPS）就与原厂卡在 450 W 下的吞吐（180 TFLOPS）相当。

数据手册上的 tensor 峰值都按照 boost 频率计算（NVIDIA 的脚注为 “Peak rates are based on GPU Boost Clock”），而持续负载下的实际频率由功耗墙决定，所以持续吞吐既可能高于、也可能远低于规格峰值：

- 原厂 4090 的 165 TFLOPS 是按照 2520 MHz 计算的，而它在 450 W 下可以运行在 2790 MHz，实测达到 180 TFLOPS，高于规格。
- RTX 6000 Ada 的 364 TFLOPS 要求 142 个 SM 都运行在 2505 MHz，但它的功耗墙只有 300 W，并且无法上调。它与 4090 使用同一颗 AD102，tensor 同样是全速，因此在 300 W 下同样会触及功耗墙。在公开的 [geforce-half-rate](https://github.com/juliensimon/geforce-half-rate) 测试中（`cublasGemmEx` 默认算法，8192³），6000 Ada 的 BF16→FP32 只有 104 TFLOPS，运行 GEMM 时 SM 频率的中位数不到 1000 MHz。同一套测试中原厂 4090 为 156–161 TFLOPS，与本文测得的 166 TFLOPS 接近，所以两边的数字可以放在一起比较：同样使用 `cublasGemmEx` 的默认路径，解锁 4090 在 300 W 下为 126 TFLOPS，450 W 下为 188 TFLOPS；换用最优 kernel 之后，300 W 下为 177 TFLOPS，450 W 下为 283 TFLOPS。因此 6000 Ada 的持续性能与 300 W 的解锁 4090 处于同一量级，而 450 W 的解锁 4090 则远高于它。
- RTX 5090 的 FP32 累加同样是半速，BF16→FP32 的规格为 209.5 TFLOPS，即每 SM 每周期 512 flop，并且目前没有解锁的方法。它依靠 170 个 SM、更高的频率和 575 W 的功耗墙弥补了一部分差距：同一套公开测试中 `cublasGemmEx` 为 224 TFLOPS，[QuACK](https://github.com/Dao-AILab/quack) 为它手写的 kernel 为 234–239 TFLOPS。解锁 4090 的最优 kernel 达到 283 TFLOPS，是 5090 的 1.2 倍；而在默认路径下，解锁 4090 的 188 TFLOPS 则低于 5090 的 224 TFLOPS。

加速比随功耗墙的变化如下图所示：

::: {.figure}
![](/figures/2be7cbf9ae9b6ad29f2478dc627e5016016d30e2.plotly.json){height=420}

解锁前后的吞吐之比随功耗墙的变化，实线是各精度的最优 kernel，虚线是 BF16→FP32 走 cuBLASLt 默认 kernel。
:::

```{.python .cell-code}
pl = pd.read_csv(f"{DATA}/gemm/power-limit.csv")
ratio = pl.pivot_table(index=["precision", "kernel", "pl"], columns="state", values="tflops").dropna()
ratio = (ratio.on / ratio.off).rename("speedup").reset_index()

fig = go.Figure()
fig.add_hline(y=1, line={"color": GEMM_GUIDE, "width": 1})
lines = [(i, p, "best") for i, p in enumerate(GEMM_PRECISIONS)] + [(0, "BF16→FP32", "default")]
for i, prec, kernel in lines:
    part = ratio[(ratio.precision == prec) & (ratio.kernel == kernel)]
    name = prec if kernel == "best" else f"{prec}，cuBLAS 默认"
    fig.add_scatter(
        x=part.pl, y=part.speedup, mode="lines+markers", name=name,
        line={"color": blogfig.COLORWAY[i], "dash": GEMM_KERNEL_DASH[kernel]}, marker={"size": 6},
        hovertemplate=name + "，%{x} W：%{y:.2f}×<extra></extra>",
    )
fig.update_xaxes(title="功耗墙（W）", dtick=50)
fig.update_yaxes(title="解锁 ÷ 原厂", tickformat=".1f")
fig.show()
```

在 275 W 以下，BF16→FP32 的加速比只有 1.02–1.08 倍，其原因在于电压。当 GPU 受功耗墙限制时，吞吐等于可用的功耗除以每次运算所消耗的能量，而与每个周期能够发射多少运算无关，因此解锁只有在降低每次运算的能耗时才能提高吞吐。将锁频下的整卡功耗减去同频的空闲功耗，可以得到动态功耗；由于动态功耗 ∝ 电容 × 电压² × 频率，在负载不变时，如果动态功耗除以频率得到的每周期能耗保持不变，就说明电压没有变化。

::: {.figure .l-page}
![](/figures/91d2101e91eb67d412b5647b3b4d7d9eadf715db.plotly.json){height=400}

锁频下 BF16→FP32 GEMM（最优 kernel）的动态能耗，即整卡功耗减去同频空闲功耗，分别按每个周期和每次运算计算。
竖线是 450 W 功耗墙下两种状态实际跑到的频率。
:::

```{.python .cell-code}
energy = pd.read_csv(f"{DATA}/gemm/energy.csv")
energy["dyn_w"] = energy.power_w - energy.idle_w
energy["nj_per_cycle"] = energy.dyn_w / energy.sm_mhz * 1e3
energy["pj_per_flop"] = energy.dyn_w / energy.tflops

# 450 W 功耗墙下实际跑到的频率，取自功耗墙扫描
pl = pd.read_csv(f"{DATA}/gemm/power-limit.csv")
at450 = pl[(pl.precision == "BF16→FP32") & (pl.kernel == "best") & (pl.pl == 450)].set_index("state").sm_mhz

panels = {"nj_per_cycle": "每周期动态能耗（nJ）", "pj_per_flop": "每次运算的动态能耗（pJ）"}


def energy_draw(height):
    fig = make_subplots(rows=1, cols=2, subplot_titles=list(panels.values()), horizontal_spacing=0.08)
    for col, (metric, title) in enumerate(panels.items(), start=1):
        for state, name in GEMM_STATE.items():
            part = energy[energy.state == state].sort_values("sm_mhz")
            unit = "nJ" if metric == "nj_per_cycle" else "pJ"
            fig.add_scatter(
                x=part.sm_mhz, y=part[metric], mode="lines+markers", name=name, legendgroup=state,
                showlegend=col == 1, line={"color": GEMM_STATE_COLOR[state]},
                customdata=part[["power_w", "idle_w"]],
                hovertemplate=name + "，%{x:.0f} MHz：%{y:.2f} " + unit
                + "<br>负载 %{customdata[0]:.0f} W，空闲 %{customdata[1]:.0f} W<extra></extra>",
                row=1, col=col,
            )
            fig.add_vline(x=at450[state], line={"color": GEMM_STATE_COLOR[state], "width": 1, "dash": "dot"},
                          row=1, col=col)
        fig.update_yaxes(rangemode="tozero", row=1, col=col)
    for state, name in GEMM_STATE.items():
        fig.add_annotation(
            x=at450[state], y=1, xref="x", yref="y domain", text=f"{name} 450 W", showarrow=False,
            xanchor="right", yanchor="top", xshift=-4,
        )
    fig.update_xaxes(title="SM 频率（MHz）", dtick=500)
    fig.update_layout(height=height, legend={"y": 1.12}, margin={"t": 72})
    return fig


blogfig.responsive((560, energy_draw(400)), (0, blogfig.tabs(energy_draw(400), list(panels.values()), height=440))).show()
```

在 2300 MHz 以下，电压停留在下限：原厂卡每周期的动态能耗约为 97 nJ，在 1200–2300 MHz 之间基本不变，此后一路上升到 2790 MHz 时的 135 nJ，即 1.39 倍，相当于电压升高了约 18%（驱动不报告电压，这一数字是从功耗推算的）。解锁之后，每个周期完成的运算翻倍，动态能耗却只增加了 0.8 倍（173–183 nJ），这是因为时钟树、指令发射等随周期产生的开销被分摊到了更多的运算上，而数据搬运和乘加本身的能耗没有变化。折算成每次运算的能耗，在电压下限的区间内，原厂为 1.51 pJ，解锁为 1.39 pJ，只节省了 8%，这也就是功耗墙较低时解锁所能带来的最大收益，与 150–275 W 下实测的 1.02–1.08 倍相符。

450 W 下的大幅收益则来自原厂卡一侧的能耗上升。原厂卡在 450 W 下已经达到 2790 MHz 的最高频率，电压处于曲线最陡的一段，每次运算需要 2.09 pJ；而解锁卡在同样的 450 W 下只运行在 2220 MHz，电压仍然在下限附近，每次运算只需要 1.38 pJ。

::: tip
测量吞吐时应当使用随机数据。在同一频率、同一 kernel 下，全零输入的功耗只有随机输入的一半多一点（解锁，2100 MHz：230 W 对 418 W），因为 GEMM 的功耗主要花费在数据搬运和比特翻转上，所以用全零或小整数测得的功耗偏低，在触及功耗墙时测得的吞吐则偏高。
:::

#### 整机的能效

当机房按机柜限制供电、按 kW 计费时，需要比较的是整机每 kW 的吞吐。一台超微 4124 8 卡机中 GPU 以外的部分（CPU、内存、风扇和网卡）在满载时约为 650 W：BMC 读到 GPU 合计 3.32 kW 时，整机功耗为 3.97 kW。按照“整机功耗 = 8 × 单卡实测功耗 + 650 W”换算，结果如下图所示：

::: {.figure}
![](/figures/043454c1ab8ef13fb3c31f64aa8957ad9a0e7bba.plotly.json){height=420}

8 卡机整机每 kW 的 BF16→FP32 GEMM 吞吐随单卡功耗墙的变化。
:::

```{.python .cell-code}
pl = pd.read_csv(f"{DATA}/gemm/power-limit.csv")
GEMM_NODE_OTHER_W = 650  # 8 卡机除 GPU 以外的满载功耗
node = pl[pl.precision == "BF16→FP32"].copy()
node["node_kw"] = (8 * node.power_w + GEMM_NODE_OTHER_W) / 1e3
node["tflops_per_kw"] = 8 * node.tflops / node.node_kw

fig = go.Figure()
for kernel in ("best", "default"):
    for state, sname in GEMM_STATE.items():
        part = node[(node.kernel == kernel) & (node.state == state)]
        name = f"{sname}，{GEMM_KERNEL[kernel]}"
        fig.add_scatter(
            x=part.pl, y=part.tflops_per_kw, mode="lines+markers", name=name,
            line={"color": GEMM_STATE_COLOR[state], "dash": GEMM_KERNEL_DASH[kernel]}, marker={"size": 6},
            customdata=np.c_[part.node_kw, 8 * part.tflops],
            hovertemplate=name + "，单卡 %{x} W<br>整机 %{customdata[0]:.2f} kW，8 卡 %{customdata[1]:.0f} TFLOPS"
            "<br>%{y:.0f} TFLOPS/kW<extra></extra>",
        )
fig.update_xaxes(title="单卡功耗墙（W）", dtick=50)
fig.update_yaxes(title="整机 TFLOPS / kW", rangemode="tozero")
fig.show()
```

对于原厂卡，限制功耗是划算的：275 W 时为 429 TFLOPS/kW，而 450 W 时只剩 346 TFLOPS/kW，因为超过 300 W 以后，增加的功耗大部分用于抬高电压。解锁卡的情况则相反，450 W 时达到 537 TFLOPS/kW，比原厂卡最节能的运行方式还要高 25%，这是因为 GPU 本身的每瓦吞吐在 300–450 W 之间基本不变，而整机 650 W 的固定开销在 GPU 功耗越高时摊得越薄。这一结论的前提是使用正确的 kernel，在使用 cuBLAS 默认 kernel 时，解锁卡在 450 W 下只有 349 TFLOPS/kW，与原厂卡相差无几。

因此解锁之后应当让卡运行在 450 W 的功耗墙上。涡轮卡如果因为散热不足而无法达到 450 W，吞吐也会随功耗成比例下降，所以「散热」一节中的风道问题在解锁之后更加重要。

#### Attention

现成的 attention kernel 在原厂卡上已经贴近半速的上限，例如 FA2 前向每 SM 每周期完成 450–480 次浮点运算，而上限为 512，因此解锁之后无须更换 kernel 就能直接获得收益。在 450 W 下，FlashAttention 2、FlashInfer、cuDNN 和 PyTorch SDPA 的默认路径的精确 BF16 前向快 1.3–1.6 倍，在 DiT 的形状上都在 1.44 倍以上，训练（前向 + 反向）则快 1.3–1.5 倍。解锁之后，FA2 前向每 SM 每周期的运算量达到 780–900，转而受 450 W 功耗墙的限制。

测试使用一张 24G 4090，功耗墙为 450 W，输入为随机数据，每个点持续运行 5 s 取平均值。负载包括 DiT（Flux 1024² 图像、Wan 2.1 480p 视频和 head dim 64 的 DiT）以及因果 LLM 的 prefill（2K、8K 和 32K）。软件为 PyTorch 2.15（自带 cuDNN 9.26）、flash-attn 2.8.3、FlashInfer 0.7.3、FA4 4.0.0b38 的 sm80 路径和 SageAttention 1.0.6，全部使用预编译包；此外还用 Triton 编写了一组 FA2 算法的 kernel，以覆盖库中没有的精度组合。

::: {.figure .l-page-outset}
![](/figures/37588a3f54396c7820ccdb22878327cf06257c40.plotly.json){height=560}

450 W 功耗墙下各 attention kernel 的持续吞吐，蓝点是原厂，橙点是解锁，数字是加速比。用菜单切换负载。
带 * 的是有损量化，按精确 attention 的运算量折算成 TFLOPS。
:::

```{.python .cell-code}
attn = pd.read_csv(f"{DATA}/sdpa/attention-450w.csv")
wide = attn.pivot_table(index=["case", "pass", "kernel"], columns="state", values=["tflops", "sm_mhz", "power_w"])
wide.columns = [f"{v}_{s}" for v, s in wide.columns]
wide = wide.reset_index()

cases = {
    "dit-flux": "DiT：Flux 1024² 图像",
    "dit-wan": "DiT：Wan 2.1 480p 视频",
    "dit-hd64": "DiT：head dim 64",
    "llm-2k": "LLM 因果 prefill：2K",
    "llm-8k": "LLM 因果 prefill：8K",
    "llm-32k": "LLM 因果 prefill：32K",
}
passes = {"fwd": "前向", "bwd": "反向", "fwdbwd": "前向 + 反向"}
# 从上到下：现成的库、自写的 Triton，最后是有损量化
kernels = [
    "FlashAttention 2", "FlashInfer", "SDPA 默认（flash）", "SDPA cuDNN", "SDPA efficient", "FA4（sm80 路径）",
    "Triton bf16", "Triton fp16 累加", "SageAttention 1 *", "Triton int8 QK + fp16 累加 PV *",
    "Triton fp8 QK + fp8 PV *", "Triton int8 QK + fp8 PV *",
]
off_color, on_color = blogfig.COLORWAY[0], blogfig.COLORWAY[1]



def attn_draw(height):
    fig = make_subplots(rows=1, cols=3, shared_yaxes=True, horizontal_spacing=0.04,
                        column_widths=[0.46, 0.27, 0.27], subplot_titles=list(passes.values()))
    owner = []  # 每条 trace 属于哪个负载，菜单靠它切换
    for case in cases:
        for col, p in enumerate(passes, start=1):
            d = wide[(wide.case == case) & (wide["pass"] == p)].copy()
            d["order"] = d.kernel.map(kernels.index)
            d = d.sort_values("order")
            d["speedup"] = d["tflops_解锁"] / d["tflops_原厂"]
            first = case == "dit-flux"
            # 两点之间的连线
            xs, ys = [], []
            for _, r in d.iterrows():
                xs += [r["tflops_原厂"], r["tflops_解锁"], None]
                ys += [r.kernel, r.kernel, None]
            fig.add_scatter(x=xs, y=ys, mode="lines", line={"color": "#9c9c9c", "width": 2},
                            hoverinfo="skip", showlegend=False, visible=first, row=1, col=col)
            for state, color in (("原厂", off_color), ("解锁", on_color)):
                on = state == "解锁"
                fig.add_scatter(
                    x=d[f"tflops_{state}"], y=d.kernel, name=state, legendgroup=state,
                    showlegend=col == 1, visible=first,
                    mode="markers+text" if on else "markers",
                    text=[f"{s:.2f}×" for s in d.speedup] if on else None,
                    textposition="middle right", textfont={"size": 11},
                    marker={"color": color, "size": 10},
                    customdata=np.c_[d[f"sm_mhz_{state}"], d[f"power_w_{state}"], d.speedup],
                    hovertemplate=f"%{{y}}<br>{state}：%{{x:.0f}} TFLOPS<br>%{{customdata[0]:.0f}} MHz，%{{customdata[1]:.0f}} W"
                    + ("<br>加速比 %{customdata[2]:.2f}×" if on else "") + "<extra></extra>",
                    row=1, col=col,
                )
            owner += [case] * 3

    fig.update_yaxes(categoryorder="array", categoryarray=kernels[::-1], showgrid=False)
    fig.update_xaxes(range=[0, 560], row=1, col=1)
    fig.update_xaxes(range=[0, 290], row=1, col=2)
    fig.update_xaxes(range=[0, 290], row=1, col=3)
    fig.update_xaxes(title="TFLOPS")
    buttons = [
        {"label": label, "method": "update", "args": [{"visible": [o == case for o in owner]}]}
        for case, label in cases.items()
    ]
    fig.update_layout(
        height=height,
        updatemenus=[{"buttons": buttons, "x": 1, "xanchor": "right", "y": 1.1, "yanchor": "bottom"}],
        legend={"y": 1.1},  # 和菜单放在同一行，让出子图的标题
        margin={"t": 96},
    )
    return fig


blogfig.responsive(
    (700, attn_draw(560)),
    (0, blogfig.tabs(attn_draw(560), list(passes.values()), height=620, legend_y=-0.1)),
).show()
```

现成的精确 kernel 之间差距不大，解锁之后，同一负载上最快与最慢的 kernel 相差 6–12%（不计 efficient 后端）。在非因果、head dim 128 的 DiT 上，FA2 最快，Flux 形状下为 257 TFLOPS，Wan 形状下为 273 TFLOPS；在因果 LLM 上，FlashInfer 最快，FA2 慢 5–8%；在 head dim 64 上，FA4 的 sm80 路径最快，而 FA2 的 d64 前向 kernel 存在大量寄存器溢出，慢 7%。训练时可以使用 FA2，或者 SDPA 的默认路径（其内部就是 FA2），cuDNN 的前向与 FA2 互有胜负，反向则慢 9–20%。

无法获得解锁收益的有以下三类：

1. **SDPA 的 efficient 后端。** 它的速度本来就只有 flash 后端的一半多，LLM 8K 上前向为 137 TFLOPS，反向为 66 TFLOPS，并且反向在解锁前后几乎没有变化。即使不指定后端，也可能落到这个后端上：向 `F.scaled_dot_product_attention` 传入显式的 `attn_mask` 张量时，默认路径选择的就是 efficient 后端。在下文的 FLUX.2 klein 4B 上将 attention 换成 efficient 后端，训练每一行的时间从 2.60 s 增加到 3.40 s。
2. **原厂卡上已经满速的路径。** FP16 输入且 FP16 累加的路径和 INT8 输入的路径在原厂卡上本来就是全速，解锁不会改变它们，所以 SageAttention 1（INT8 QK 和 FP16 累加的 PV）在解锁前后同样快。以前在原厂 4090 上用 FP16 累加换取速度的做法也因此失去了意义，因为解锁后 BF16 输入、FP32 累加的速度相同，并且没有 FP16 溢出的风险。
3. **量化 attention。** INT8 QK 加 FP8 PV（FP32 累加）只有 PV 一半被加速，快 1.11–1.18 倍；FP8 QK 加 FP8 PV 两半都被加速，快 1.32–1.44 倍，而绝对速度与前者相差 5% 以内。

::: warning
**因果掩码不要写成张量。** 在 LLM 8K 上，如果将因果掩码做成 8192×8192 的 bool 或 float 张量传给 `attn_mask`，SDPA 会选择 efficient 后端，并且不会跳过被掩掉的块，每次需要 20–21 ms；改成 `is_causal=True` 之后使用 flash 后端，只需要 4.3 ms，快 5 倍。
:::

反向的收益小于前向：FA2 反向快 1.25–1.33 倍，head dim 64 时为 1.51 倍。在 Nsight Compute 中，解锁后 FA2 前向的 tensor 管线占用从 47% 提高到 84–86%，而反向只达到 72–73%，原因在于反向的每一对 Q、K 块需要完成 5 次 GEMM，其间夹杂着逐元素运算，P 和 dS 需要先写回共享内存才能参与后续的 GEMM，dQ 还需要原子地累加到 L2 上，这些开销在 tensor 不再是瓶颈之后就暴露了出来。

Attention 的收益同样只在较高的功耗墙下出现，其原因与 GEMM 相同：300 W 时精确 kernel 只快 1.05–1.23 倍，250 W 及以下则基本没有收益。

与原厂 5090 相比，解锁 4090 在精确 BF16 attention 上持平或者领先。在公开的 5090 实测中，FA2 前向在 4K 以上的序列上为 192–215 TFLOPS，FlashInfer 最快的路径为 226–231 TFLOPS，而解锁 4090 在 450 W 下持续达到 248–273 TFLOPS；并且这些 5090 的数字大多来自短时测试，本文的数据则是持续 5 s 的平均值。在量化 attention 上则是 5090 领先，因为它具有满速的 FP16 累加 FP8、block-scaled FP8 和 FP4 路径。

#### 使用 torch.compile 替换 cuBLAS 的默认 kernel

如前文所述，cuBLAS 默认选择的 kernel 在解锁之后只快 1.1 倍左右，所以 GEMM 需要换用其他的 kernel 才能获得解锁的收益。在下文的 klein 4B 上，eager 模式下的 GEMM 全部是 cuBLAS 的 `ampere_bf16_s16816gemm_bf16_128x64` 和 `s1688gemm_bf16_128x64_sliced1x2`，折合约 186 TFLOPS。

更换 kernel 最简便的方法是 `torch.compile` 的 max-autotune 模式：Inductor 会在实际的形状上将一批 Triton GEMM 模板连同 cuBLAS 一起运行一遍，从中选择最快的 kernel，同时将 GEMM 之后的逐元素运算融合进 GEMM 的 epilogue。在 klein 4B 上，它选出的 Triton GEMM 达到 252 TFLOPS。默认模式的 compile 只进行逐元素运算的融合，GEMM 仍然交给 cuBLAS 执行。

最简单的用法是编译整个模型：

```python
model = torch.compile(model, mode="max-autotune-no-cudagraphs", dynamic=False)
```

由于 DiT 和 LLM 都由同一种 block 重复几十次构成，更好的做法是只编译 block（PyTorch 称为 regional compilation），这样同一类 block 只需要编译和调优一次，其余的 block 可以直接复用，而 block 之外的嵌入和输入输出处理则保留在 eager 模式下。

```python
for block in model.blocks:
    block.compile(mode="max-autotune-no-cudagraphs", fullgraph=True, dynamic=False)

# diffusers 的模型自带这个方法
transformer.compile_repeated_blocks(mode="max-autotune-no-cudagraphs", fullgraph=True, dynamic=False)
```

使用时需要注意以下几点：

- **使用 `max-autotune-no-cudagraphs`。** `max-autotune` 还会启用 CUDA graph，而长序列 DiT 的单个 kernel 就需要运行几毫秒，klein 的 profile 中 kernel 时间之和等于墙钟时间，说明 launch 的开销可以忽略，CUDA graph 也就无法节省时间。
- **形状特化。** `dynamic=False` 使 Inductor 按照具体的形状调优，所以每出现一种新的序列长度或 batch 大小，都需要重新编译和调优；按分辨率分桶训练时如何避免逐桶编译，见下文「变长序列」一节。
- **首次编译很慢。** klein 4B 首次 max-autotune 约需 6 分钟，此后读取磁盘缓存，约需 40 s。
- **将缓存放在磁盘上。** Inductor 的缓存默认位于 `/tmp` 下，而 `/tmp` 是容量较小的 tmpfs 时（例如 7.8 GB），打开穷举搜索（`torch._inductor.config.max_autotune_gemm_search_space = "EXHAUSTIVE"`）会直接写满并报错，十几种配置的缓存合计接近 10 GB。因此应当用环境变量将缓存目录指向磁盘：

  ```bash
  export TORCHINDUCTOR_CACHE_DIR=/data/inductor-cache
  ```

- **解锁前后分开缓存。** Autotune 的选择是在当时的卡上实测得到的，而原厂卡上各种 GEMM kernel 都受半速上限的限制，速度几乎相同，在原厂卡上得到的选择对解锁卡没有参考价值，所以原厂和解锁两种状态应当分别使用独立的缓存目录。
- **`fullgraph=True`。** 遇到 graph break 时直接报错，所以修改代码时可以用它检查每个 block 是否被完整地编译，避免悄悄退回 eager 模式。
- **数值误差。** Compile 之后的数值误差小于 eager：klein 4B 的前向输出相对于 FP32 参考的相对误差，BF16 eager 为 0.026，max-autotune 为 0.020，因为融合后的 kernel 在 FP32 中完成一串逐元素运算之后才舍入一次，而 eager 的每一步都需要舍入到 BF16。此外，autotune 在不同的进程中可能选择不同的 kernel，所以梯度会在 BF16 噪声的量级上发生变化。

**将旧代码交给 AI 迁移到新版 PyTorch。** 许多训练代码仍然停留在没有 compile 的写法上，例如手写的 attention、显式的掩码张量和整块的 checkpoint，而这类迁移工作量大但难度不高，适合交给 AI agent 完成。klein 4B 的生产代码使用 torch 2.12 和 eager 模式，下文的优化模块 `klein_opt.py` 则由 Claude 根据一份任务说明编写，其中升级到 torch 2.15 和 diffusers main、选择 API、编写 monkeypatch、对照 FP32 参考验证数值以及运行消融实验都由 agent 完成，人只负责提出要求和检查结果。这些优化用到的都是现成的接口，包括 diffusers 的 `compile_repeated_blocks`、`set_attention_backend` 和 PyTorch 的 `create_selective_checkpoint_contexts`。给 AI 的要求可以参照以下几点：

- 升级到最新的 PyTorch 和 diffusers / transformers；
- 每个 block 都能够用 `fullgraph=True` 编译；
- Attention 统一使用 SDPA 或者库提供的后端开关，因果掩码使用 `is_causal=True`；
- 修改之后对照 FP32 参考比较输出和梯度，误差不超过 BF16 eager 自身误差的 1.2 倍。

#### 实例：FLUX.2 klein 4B 的 LoRA 训练

本节的例子是 FLUX.2-klein-base-4B 的 LoRA 强化学习微调。网络由 5 个双流 block 和 20 个单流 block 组成，隐藏维度为 3072，共 24 个头，每个头 128 维。任务是图像编辑，参考图拼接在序列中：880×1184 的图像对应 4070 个 latent token，目标图和参考图各一份，再加上 512 个文本 token，序列长度为 8652。PEFT LoRA（r = 32）挂在 60 个 Linear 层上，权重和激活都是 BF16。一次 B = 1 的前向需要 76.1 TFLOP，其中 GEMM 为 53.1 TFLOP，attention 为 23.0 TFLOP。

每个 epoch 包含两段负载，所占的时间大致各为一半：

- **Rollout**：采样，即 no-grad 前向，B = 2；
- **Training**：每行 B = 1，依次进行 no-grad 前向、带梯度的前向和反向，并且逐 block 进行 checkpoint。

测试使用一张 24G 4090，功耗墙为 450 W，加载真实权重，软件为 torch 2.15。原厂卡在 eager 模式下的 training 为每行 2.98 s，与生产环境（torch 2.12）实测的每行 3.2 s 相当。解锁并进行软件优化之后，rollout 快 2.08 倍，training 快 2.16 倍；在 48G 卡上去掉 checkpoint 的重算之后，training 快 2.49 倍。

::: {.figure .l-page-outset}
![](/figures/614e3bc16216117d74dc45ce46bb37a01545afbe.plotly.json){height=660}

每一步优化之后的时间，柱上的数字是累计加速比。“先解锁”是先解锁再做软件优化，“后解锁”是先做软件优化、最后解锁；
rollout 是每次 B = 2 的前向，training 是每行。“不重算”一步是 48G 卡的外推值；
“其余优化”是外部 FA2、LoRA 折进 GEMM，training 还包括保留 attention 输出。
:::

```{.python .cell-code}
steps = pd.read_csv(f"{DATA}/klein/steps.csv")
names = {
    "原厂 eager": "原厂<br>eager",
    "FA2 + LoRA 折进 GEMM": "其余优化",
    "FA2 + LoRA 折进 GEMM + 保留 attention 输出": "其余优化",
    "不重算（48G）": "不重算<br>（48G）",
    "保留 attention 输出": "保留<br>attention<br>输出",
    "LoRA 折进 GEMM": "LoRA<br>折进<br>GEMM",
    "逐 block compile": "逐 block<br>compile",
    "max-autotune": "max-<br>autotune",
    "外部 FA2": "外部<br>FA2",
}
workloads = {"rollout": "rollout，B = 2 前向", "training": "training，每行"}
orders = ["先解锁", "后解锁"]


def steps_draw(height, horizontal=False):
    """2 行 2 列。horizontal=True 时柱子横着画，步骤的名字在左边，给窄屏用。"""
    fig = make_subplots(
        rows=2, cols=2, shared_yaxes=not horizontal, column_titles=orders, row_titles=list(workloads.values()),
        column_widths=[0.56, 0.44], horizontal_spacing=0.04, vertical_spacing=0.16,
    )
    for row, workload in enumerate(workloads, start=1):
        for col, order in enumerate(orders, start=1):
            s = steps[(steps.workload == workload) & (steps.order == order)]
            t = s.seconds.to_numpy()
            after = np.r_[t, t[-1]]  # 每根柱子之后的时间，最后一根是合计
            speedup = t[0] / after
            text = ([f"{t[0]:.2f} s"] + [f"{x:.2f}×" for x in speedup[1:-1]]
                    + [f"{t[-1]:.2f} s<br>{speedup[-1]:.2f}×"])
            labels = [names.get(n, n) for n in s.step] + ["最终"]
            values = [t[0], *np.diff(t), t[-1]]
            if horizontal:
                labels = [label.replace("-<br>", "-").replace("<br>（", "（").replace("<br>", " ") for label in labels]
            fig.add_waterfall(
                **({"y": labels, "x": values, "orientation": "h"} if horizontal else {"x": labels, "y": values}),
                measure=["absolute"] + ["relative"] * (len(t) - 1) + ["total"],
                text=text, textposition="outside", textfont={"size": 11}, constraintext="none",
                customdata=np.c_[after, speedup],
                hovertemplate="%{x}<br>之后 %{customdata[0]:.3f} s，累计 %{customdata[1]:.2f}×<extra></extra>",
                decreasing={"marker": {"color": blogfig.COLORWAY[2]}},
                totals={"marker": {"color": blogfig.COLORWAY[0]}},
                connector={"line": {"color": "#9c9c9c", "width": 1}},
                showlegend=False, row=row, col=col,
            )
        top = steps[steps.workload == workload].seconds.max() * 1.18
        value_axis, label_axis = (fig.update_xaxes, fig.update_yaxes) if horizontal else (fig.update_yaxes, fig.update_xaxes)
        value_axis(range=[0, top * (1.15 if horizontal else 1)], row=row)
        value_axis(title="时间（s）", row=row, col=1 if not horizontal else None)
        label_axis(tickangle=0, tickfont={"size": 11}, row=row)
        if horizontal:
            fig.update_yaxes(autorange="reversed", row=row)
    fig.update_layout(height=height, margin={"t": 56, "r": 40})
    return fig


blogfig.responsive(
    (680, steps_draw(660)),
    (450, blogfig.tabs(steps_draw(660), orders, height=700)),
    (0, blogfig.tabs(steps_draw(660, horizontal=True), orders, height=760)),
).show()
```

解锁与 max-autotune 的收益相互依赖。如果将解锁放在最前面计算，它只带来 1.15–1.17 倍的加速，而放在软件优化之后计算，则是 1.43–1.49 倍；同样，max-autotune 在原厂卡上只比默认模式的 compile 快 2–4%，在解锁之后则快 24%。这是因为原厂卡上的 GEMM 受半速上限的限制，任何 kernel 的速度都相同，而解锁之后，cuBLAS 默认的 kernel 无法跟上翻倍的发射率，只有 Inductor 调优得到的 Triton GEMM 才能充分利用。所以单独评估其中任何一项，都会低估两者结合的效果，公开测试中解锁只快 1.1–1.2 倍的结论正是这样得出的。

下图将 kernel 时间按照 GEMM、attention 和其余的逐元素运算拆分：

::: {.figure .l-page-outset}
![](/figures/bc97e4f5bf794cd15062db3e5a382c5b42419f69.plotly.json){height=420}

四种配置下 GEMM、attention 和逐元素等其他 kernel 的时间，柱顶是合计。GPU 没有空闲，合计就是墙钟。
:::

```{.python .cell-code}
cfg = pd.read_csv(f"{DATA}/klein/configs.csv")
configs = {"eager": "eager", "逐 block compile": "compile", "逐 block compile max-autotune": "max-<br>autotune", "组合": "组合"}
parts = {"gemm_s": "GEMM", "attention_s": "attention", "other_s": "逐元素等"}
workloads = {"rollout": 1.55, "training": 3.4}  # 纵轴上限
cfg_states = ["原厂", "解锁"]


def cfg_draw(grid, height):
    """grid=False：一行 4 格；grid=True：2 行 2 列，每行一种负载，每列一种状态。"""
    panels = [(w, s) for w in workloads for s in cfg_states]
    if grid:
        fig = make_subplots(rows=2, cols=2, column_titles=cfg_states, row_titles=list(workloads),
                            horizontal_spacing=0.06, vertical_spacing=0.12)
        place = {p: (i // 2 + 1, i % 2 + 1) for i, p in enumerate(panels)}
    else:
        fig = make_subplots(rows=1, cols=4, horizontal_spacing=0.04, subplot_titles=[f"{w}，{s}" for w, s in panels])
        place = {p: (1, i + 1) for i, p in enumerate(panels)}
    for k, (workload, state) in enumerate(panels):
        row, col = place[(workload, state)]
        d = cfg[(cfg.state == state) & (cfg.workload == workload)].set_index("config").loc[list(configs)]
        x = list(configs.values())
        for i, (key, name) in enumerate(parts.items()):
            fig.add_bar(
                x=x, y=d[key], name=name, legendgroup=name, showlegend=k == 0,
                marker_color=blogfig.COLORWAY[i],
                hovertemplate=f"{workload}，{state}，%{{x}}<br>{name} %{{y:.2f}} s<extra></extra>",
                row=row, col=col,
            )
        fig.add_scatter(
            x=x, y=d.seconds, mode="text", text=[f"{v:.2f} s" for v in d.seconds],
            textposition="top center", showlegend=False, hoverinfo="skip", row=row, col=col,
        )
        # 同一种负载的两格共用纵轴
        first = place[(workload, cfg_states[0])]
        if state == cfg_states[0]:
            fig.update_yaxes(range=[0, workloads[workload]], row=row, col=col)
            if col == 1:
                fig.update_yaxes(title="kernel 时间（s）", row=row, col=col)
        else:
            anchor = fig.get_subplot(*first).yaxis.plotly_name.replace("axis", "")
            fig.update_yaxes(matches=anchor, showticklabels=False, row=row, col=col)
    fig.update_xaxes(tickangle=0, tickfont={"size": 11})
    fig.update_layout(height=height, barmode="stack", bargap=0.3, legend={"y": 1.1 if not grid else 1.06},
                      margin={"t": 72})
    return fig


blogfig.responsive(
    (900, cfg_draw(False, 420)),
    (520, cfg_draw(True, 640)),
    (0, blogfig.tabs(cfg_draw(True, 640), cfg_states, height=680)),
).show()
```

在原厂卡上，GEMM 的时间存在一个硬性的下限：无论使用哪种 kernel，rollout 中 GEMM 的时间都是 0.64 s，折合 166 TFLOPS，而 2770 MHz 下的半速峰值为 181 TFLOPS。解锁之后，cuBLAS 默认的 kernel 只能将这一时间降低到 0.56 s，max-autotune 则可以降低到 0.42 s。与此同时，attention 在解锁之后无须更换 kernel 就直接快 1.5–1.7 倍，其有效速率约为 250 TFLOPS，与前文 Flux 形状的结果一致。

在 eager 模式下，最大的浪费来自逐元素运算：modulation、LayerNorm、q/k RMSNorm、RoPE、SwiGLU、残差 gate 以及 LoRA 的缩放和加法，在 eager 模式下占 rollout kernel 时间的 37%（0.42 s），而 compile 之后只剩下 0.06–0.07 s。这一部分的收益使用默认模式的 compile 就能获得，与解锁无关。

优化之后，GPU 始终运行在功耗墙上，功耗稳定在 440–457 W，频率则从 eager 模式下的 2720–2740 MHz 降低到 2380–2530 MHz，所以此时限制吞吐的是功耗墙，再降低功耗墙会直接损失速度。在组合配置的 rollout 中，GEMM 占 63%（260 TFLOPS），attention 占 28%，逐元素运算占 8%，其中 GEMM 距离 450 W 下最优 kernel 的 283 TFLOPS 还有约 8% 的差距。

所有配置都通过了数值验收，前向输出和 LoRA 梯度相对于 FP32 参考的误差都不超过 BF16 eager 自身误差的 1.2 倍。

**LoRA 折进 GEMM。** PEFT 的 LoRA 前向依次计算 base GEMM、A GEMM 和 B GEMM，然后乘以 scaling 并加回 base 的输出。单流 block 中 `to_qkv_mlp_proj` 的输出宽度为 27648，B GEMM 的写出、乘以 scaling 和加回这几步需要对这个全尺寸的张量多读写 5 次，20 个单流 block 合计，每次 rollout 前向约需 0.1 s。由于 LoRA 的秩只有 32，它可以沿 K 维拼接进 base 的 GEMM：

$$
y = x W^\top + s \,(x A^\top) B^\top = \big[\, x \;\big|\; s\, x A^\top \,\big] \, \big[\, W \;\big|\; B \,\big]^\top
$$

权重是一块形状为 $[N, K + r]$ 的缓冲区，前 $K$ 列存放 $W$，后 $r$ 列存放 $B$。将 base 的 `weight` 和 `lora_B.weight` 都替换为这块缓冲区的视图，就不会额外占用显存，并且优化器原地更新 $B$ 也就是在更新这块缓冲区。反向使用一个自定义的 `autograd.Function`，通过一次 GEMM 同时得到 $x$ 和 $xA^\top$ 的梯度。这一改动在 eager 模式下快 10%，在 compile 的基础上再快 4–5%，并且在 float64 下与 PEFT 的结果逐元素一致（差值 ≤ 6e-15）。

::: l-body-outset

```python
import types

import torch
import torch.nn.functional as F


class _CatLinear(torch.autograd.Function):
    """y = x_cat @ w_cat^T。w_cat[:, k:] 和 LoRA 的 B 共用存储，梯度只给 B，base 部分冻结。"""

    @staticmethod
    def forward(x_cat, w_cat, b):
        return F.linear(x_cat, w_cat)

    @staticmethod
    def setup_context(ctx, inputs, output):
        x_cat, w_cat, b = inputs
        ctx.save_for_backward(x_cat, w_cat)
        ctx.k = w_cat.shape[1] - b.shape[1]

    @staticmethod
    def backward(ctx, dy):
        x_cat, w_cat = ctx.saved_tensors
        dx_cat = dy @ w_cat  # 一次给出 x 和 xa 的梯度，xa 的梯度再经 autograd 传给 A
        db = dy.flatten(0, -2).t() @ x_cat[..., ctx.k :].flatten(0, -2)
        return dx_cat, None, db


def _lorak_forward(self, x, *args, **kwargs):
    # scaling 乘在 r 维的小张量上；s = 2 是 2 的幂，在 bf16 里是精确的
    xa = F.linear(x, self.lora_A["default"].weight) * self.scaling["default"]
    return _CatLinear.apply(torch.cat([x, xa], dim=-1), self.w_cat, self.lora_B["default"].weight)


for block in model.single_transformer_blocks:
    layer = block.attn.to_qkv_mlp_proj  # PEFT 的 LoraLinear
    w, b = layer.base_layer.weight, layer.lora_B["default"].weight
    k = w.shape[1]
    w_cat = torch.empty(w.shape[0], k + b.shape[1], dtype=w.dtype, device=w.device)
    w_cat[:, :k].copy_(w)
    w_cat[:, k:].copy_(b)
    # base 权重和 B 都换成 w_cat 的视图
    layer.base_layer.weight = torch.nn.Parameter(w_cat[:, :k], requires_grad=False)
    layer.lora_B["default"].weight = torch.nn.Parameter(w_cat[:, k:], requires_grad=b.requires_grad)
    layer.register_buffer("w_cat", w_cat, persistent=False)
    layer.forward = types.MethodType(_lorak_forward, layer)
```

:::

这段代码只支持一个名为 `default`、dropout 为 0 的 adapter。由于 B 的 Parameter 对象被替换，优化器需要在此之后再获取参数；B 是一个不连续的视图，保存 adapter 之前需要调用 `.contiguous()`。双流 block 中 Linear 层的输入和输出宽度都是 3072，沿 K 维拼接需要额外拷贝一份 $x$，其开销与节省的读写相当，因此双流 block 没有采用这一改动。

**选择性 checkpoint。** diffusers 的 `enable_gradient_checkpointing()` 以 block 为单位进行 checkpoint，在反向之前将整个 block 的前向重算一遍，而其中开销最大的是 attention。每个 block 的 attention 输出只有 S × 3072 × 2 B = 53 MB，重算它却需要一次完整的 flash 前向，因此可以使用 PyTorch 的选择性 checkpoint，将 attention 的输出标记为必须保存，其余部分照常重算：

::: l-body-outset

```python
import functools

import flash_attn  # 注册 torch.ops.flash_attn
import torch
from torch.utils.checkpoint import CheckpointPolicy, checkpoint, create_selective_checkpoint_contexts

SAVE = {
    torch.ops.aten._scaled_dot_product_flash_attention.default,
    torch.ops.aten._scaled_dot_product_cudnn_attention.default,
    torch.ops.aten._scaled_dot_product_efficient_attention.default,
    torch.ops.flash_attn._flash_attn_forward.default,  # 外部 FA2
}


def policy(ctx, op, *args, **kwargs):
    return CheckpointPolicy.MUST_SAVE if op in SAVE else CheckpointPolicy.PREFER_RECOMPUTE


context_fn = functools.partial(create_selective_checkpoint_contexts, policy)

model.disable_gradient_checkpointing()  # 关掉 diffusers 的逐 block checkpoint
for block in [*model.transformer_blocks, *model.single_transformer_blocks]:
    def ckpt_forward(*args, _fwd=block.forward, **kwargs):
        if not torch.is_grad_enabled():  # rollout 的 no-grad 前向不用 checkpoint
            return _fwd(*args, **kwargs)
        return checkpoint(_fwd, *args, use_reentrant=False, context_fn=context_fn, **kwargs)

    block.forward = ckpt_forward

# checkpoint 包在 block 里面，再逐 block 编译
model.compile_repeated_blocks(mode="max-autotune-no-cudagraphs", fullgraph=True, dynamic=False)
```

:::

这一改动多占用 1.1 GiB 显存，使 training 快 10%（1.53 → 1.38 s）。而能否完全不进行重算，则取决于显存的容量：

::: {.figure .l-body-outset}
![](/figures/562ab094397d00b342348bd43162bfd9b1581560.plotly.json){height=460}

training 每行的时间和峰值显存，各种 checkpoint 策略和 batch，都在 max-autotune + 外部 FA2 + LoRA 折进 GEMM 之上。
横轴是 PyTorch 向驱动申请的显存（reserved），它决定放不放得下。实心点是全尺寸实测，空心点是截短网络的外推。
:::

```{.python .cell-code}
ck = pd.read_csv(f"{DATA}/klein/checkpoint-batch.csv")
ck["measured"] = ck.row_s_meas.notna()
ck["row_s"] = ck.row_s_meas.fillna(ck.row_s_extrap)
ck["alloc"] = ck.peak_alloc_meas.fillna(ck.peak_alloc_extrap)
ck["reserved"] = ck.peak_reserved_meas.fillna(ck.peak_reserved_extrap)
ck["how"] = np.where(ck.measured, "实测", "外推")
symbols = {1: "circle", 2: "square", 4: "diamond"}

fig = go.Figure()
for i, (strategy, d) in enumerate(ck.groupby("strategy", sort=False)):
    color = blogfig.COLORWAY[i]
    fig.add_scatter(
        x=d.reserved, y=d.row_s, mode="markers", name=strategy,
        marker={
            "color": color, "size": 13, "line": {"color": color, "width": 2},
            "symbol": [symbols[b] + ("" if m else "-open") for b, m in zip(d.batch, d.measured)],
        },
        customdata=np.c_[d.batch, d.alloc, d.how],
        hovertemplate=f"{strategy}，B = %{{customdata[0]}}（%{{customdata[2]}}）"
        "<br>每行 %{y:.3f} s<br>reserved %{x:.1f} GiB，allocated %{customdata[1]:.1f} GiB<extra></extra>",
    )
# batch 的图例：只看形状
for b, s in symbols.items():
    fig.add_scatter(x=[None], y=[None], mode="markers", name=f"B = {b}",
                    marker={"symbol": s, "color": "#9c9c9c", "size": 11})
for gib, label in ((24, "24G 卡"), (48, "48G 卡")):
    fig.add_vline(x=gib, line={"color": "#9c9c9c", "width": 1, "dash": "dot"},
                  annotation_text=label, annotation_position="bottom left")
fig.update_xaxes(title="峰值显存 reserved（GiB）", range=[0, 50])
fig.update_yaxes(title="training 每行时间（s）", range=[1.1, 1.6])
fig.show()
```

增大 batch 没有收益，因为在序列长度为 8652 时，一个样本就足以占满 GPU：training 在 B = 1、2、4 时每行的时间相差不到 1%，rollout 在 B = 2、4、8 时也是如此。因此 48G 显存的用途是去掉重算。不进行 checkpoint 时，training B = 1 的峰值显存约为 31 GiB，24G 的卡无法容纳；而在 48G 的卡上，每行只需要 1.20 s，比 24G 上最好的选择性 checkpoint（1.37 s）快 13%，比逐 block checkpoint（1.53 s）快 22%。B = 2 且不重算时需要 54 GiB 左右的显存，48G 同样无法容纳，所以 batch 保持为 1，而 48G 卡上剩余的十几 GiB 显存可以留给同一张卡上的 VAE 和打分模型。

24G 无法容纳的配置是通过外推得到的：将网络截短为 1+4 和 2+8 个 block，加载对应 block 的真实权重，测量时间和峰值显存，再按照 block 数线性外推到 5+20。在 24G 能够容纳的配置上与全尺寸的实测结果对照，时间的误差不超过 0.6%，峰值 allocated 显存的误差不超过 0.2 GiB。

按照每张卡每个 epoch 采样 144 张图（每张 20 步，带 CFG，即 20 次 B = 2 的前向）、训练 1248 行来计算，网络本身的时间如下：rollout 从 3870 s 降低到 1860 s，training 从 3720 s 降低到 1720 s，在 48G 卡上则进一步降低到 1500 s。

#### 变长序列

实际的训练数据通常按照分辨率分桶，不同的桶对应不同的序列长度。在静态形状下，每出现一个新的桶都需要重新编译和调优，而 max-autotune 的每一次编译都需要几分钟；`dynamic=True` 虽然只需要编译一次，却将所有维度都视为符号，使 Inductor 无法为一部分 GEMM 选择 Triton 模板。较好的做法是只将序列所在的维度标记为动态，其余维度仍然按照具体的值特化。

下表的测试使用与上文相同的 klein 4B 负载和 5 个分辨率桶（S = 8606–8828），在解锁的 24G 4090 上以 450 W 运行，软件为 torch 2.15 和外部 FA2，所有 block 都使用 max-autotune 编译和逐 block checkpoint。LoRA 使用 [flow-control](https://github.com/Duanyll/flow-control) 训练框架中的实现，并且没有使用 LoRA 折进 GEMM 和选择性 checkpoint，所以绝对时间与上文略有不同。

| S = 8652 | 首次编译（rollout + training） | rollout | training（每行） |
| --- | --- | ---: | ---: |
| 静态形状 | 82 + 263 s，每个新的桶都需要重新编译 | 0.680 s | 1.596 s |
| 只标记序列维度 | 98 + 293 s，所有桶只需编译一次 | 0.682 s | 1.598 s |
| `dynamic=True` | 96 + 242 s，所有桶只需编译一次 | 0.775 s | 1.744 s |

只标记序列维度时，速度与静态形状只相差 0.3%，而编译的开销则大幅减少：以 15 个分辨率桶计算，静态形状在每台机器上的冷编译需要约 85 分钟，只标记序列维度则只需要约 6.5 分钟。`dynamic=True` 慢了 14%，原因在于最大的 GEMM `to_qkv_mlp_proj` 退回了 cuBLAS 的 `ampere_bf16_s16816gemm_bf16_128x64`，耗时 0.316 s，而静态形状下 Inductor 选出的 Triton GEMM 只需要 0.204 s，这正是前文中无法获得解锁收益的小 tile kernel。

标记需要在编译区域之外、调用编译后的 block 之前进行。`nn.Module.compile` 会将 block 的 forward pre-hook 也放进编译区域，在其中标记不起作用；FSDP2 的 pre-forward hook 还会将需要梯度的输入替换为新的张量，使此前的标记丢失。因此可以直接编译 `block.forward`，再在外面包一层 eager 的函数来标记序列维度，完整的实现见 flow-control 的 [`parallelize.py`](https://github.com/Duanyll/flow-control/blob/main/flow_control/adapters/parallelize.py)。下面的代码替代上文选择性 checkpoint 示例中最后一行的 `compile_repeated_blocks`：

::: l-body-outset

```python
import functools
import inspect

import torch

torch._dynamo.config.recompile_limit = 64  # 默认为 8

# forward 参数 → 序列所在的维度；文本固定 pad 到 512 个 token，不需要标记
SEQ_DIMS = {"hidden_states": 1, "image_rotary_emb": 0}


def compile_block(block):
    forward = block.forward  # 已经包好 checkpoint 的 forward
    signature = inspect.signature(type(block).forward)
    compiled = torch.compile(forward, mode="max-autotune-no-cudagraphs", fullgraph=True, dynamic=False)

    @functools.wraps(forward)
    def marked(*args, **kwargs):
        arguments = signature.bind(block, *args, **kwargs).arguments
        for name, dim in SEQ_DIMS.items():
            value = arguments.get(name)
            for tensor in value if isinstance(value, (tuple, list)) else (value,):
                if isinstance(tensor, torch.Tensor):  # RoPE 是 (cos, sin) 二元组
                    torch._dynamo.maybe_mark_dynamic(tensor, dim)
        return compiled(*args, **kwargs)

    block.forward = marked


for block in [*model.transformer_blocks, *model.single_transformer_blocks]:
    compile_block(block)
```

:::

标记使用的是 `maybe_mark_dynamic`。更严格的 `mark_dynamic` 要求给定范围内的每一个值都合法，而 Inductor 在编译 SDPA 的反向时要求输入的 stride 按 8 对齐，并因此对序列长度生成 `S % 8` 的 guard，所以使用 SDPA 时 `mark_dynamic` 会直接报 `ConstraintViolationError`；`maybe_mark_dynamic` 则允许 guard 拆分取值范围，代价是 S 为 8 的倍数的桶需要多编译一套带梯度的图。外部 FA2 是自定义算子，不会产生这条 guard。由于每种 block、batch 大小与是否求梯度的组合都需要单独的图，再加上 `S % 8` 拆出的图，图的数量很容易超过 `recompile_limit` 的默认值 8，此时 `fullgraph=True` 会直接报错，`fullgraph=False` 则会静默地退回 eager，所以需要将这一上限调大。

以上行为都是在 torch 2.15 上验证的。我建议尽量使用最新版本的 PyTorch，因为 torch.compile 在动态形状这类复杂的边界条件上做得越来越好。

#### 8 卡训练机上的验证

单卡上的收益在 8 卡训练机的实际训练中可以完整地复现。在一台装有 8 张解锁 4090 48G 的训练机上，将 8 张卡分为两组，每组 4 张卡通过 FSDP2 进行数据并行，两组同时运行同一个 klein 4B LoRA 训练任务的两种配置：eager 配置使用逐 block checkpoint，compile 配置使用逐 block 的 max-autotune 编译、只标记序列维度的动态形状和选择性 checkpoint，两者都使用 SDPA 和 LoRA 折进 GEMM，训练数据共有 15 个分辨率桶（S = 8606–8828）。每张卡每个 epoch 的时间如下：

| 每卡每 epoch | eager | compile | 加速比 |
| --- | ---: | ---: | ---: |
| rollout（12 条采样，每条 20 步，带 CFG） | 278–283 s | 185–188 s | 1.51× |
| training（96 行） | 250–255 s | 154–156 s | 1.64× |
| 合计 | 534 s | 340 s | 1.57× |

这一加速比与同一套代码在单卡上测得的结果一致，后者的 rollout 为 1.55–1.57 倍，training 为 1.66–1.68 倍。在 rollout 阶段，compile 配置的功耗为 440–448 W，SM 频率为 2175–2265 MHz，与单卡上的情况相同，始终运行在功耗墙上。编译的开销同样可以接受：冷缓存时，首次编译合计约 7 分钟，热缓存重启时则不到 1 分钟；在 15 个分辨率桶上，每个进程只编译了 10 张图，没有出现按序列长度的特化，说明在 FSDP2 的 pre-forward hook 之后标记序列维度的做法在多卡训练中同样有效。

### P2P Mod

NCCL 根据卡与卡之间的 PCIe 路径决定是否使用 P2P，当路径需要穿过 CPU 的 host bridge 时（`nvidia-smi topo -m` 中的 `NODE`、`SYS`），NCCL 默认会静默地退回 SHM，本文测试的 EPYC 和 Xeon 平台都属于这种情况，所以安装 P2P mod 之后，PyTorch 仍然可能不使用 P2P。NCCL 文档中的 `NCCL_P2P_LEVEL` 环境变量正是用于控制这一行为的：

```bash
export NCCL_P2P_LEVEL=SYS
torchrun --nproc_per_node=8 train.py
```

也可以在 Python 中设置，但需要放在 `init_process_group` 之前：

```python
import os
os.environ["NCCL_P2P_LEVEL"] = "SYS"
torch.distributed.init_process_group("nccl")
```

加上 `NCCL_DEBUG=INFO` 运行一次，日志中卡与卡之间的 channel 应当显示 `via P2P/CUMEM`：

```
NCCL INFO Channel 00/0 : 0[0] -> 1[1] via P2P/CUMEM
```

如果显示的是 `via SHM/direct/direct`，则说明 NCCL 退回了 SHM。由于 ACS 的影响只能从带宽上看出（见上一章的「部署」一节），所以还需要实际测量一次带宽。在 BAR1 只有 32G 的卡上，不应设置 `NCCL_CUMEM_ENABLE=0`，否则 NCCL 会改用旧的 peer access 接口（日志中显示为 `via P2P/IPC`），可用显存也会被限制在 32G 以内。

#### nccl-tests

使用 [nccl-tests](https://github.com/NVIDIA/nccl-tests) 从 8 B 到 1 GiB 扫描消息大小：

```bash
NCCL_P2P_LEVEL=SYS ./build/all_reduce_perf -b 8 -e 1G -f 2 -g 4
```

去掉 `NCCL_P2P_LEVEL=SYS` 再运行一遍，得到的就是 NCCL 默认退回 SHM 时的结果；在 8 卡机上则需要将 `-g 4` 改为 `-g 8`。

::: {.figure .l-page-outset}
![](/figures/feb3dfb6af6254fb0b0cc4e1d7d67af376da930c.plotly.json){height=380}

nccl-tests 的 all-reduce busbw 随消息大小的变化，每格一个平台。
:::

```{.python .cell-code}
curves = pd.read_csv(f"{DATA}/p2p/nccl_curves.csv")


def p2p_size_label(n):
    for unit, shift in (("GiB", 30), ("MiB", 20), ("KiB", 10)):
        if n >= 1 << shift:
            return f"{n / (1 << shift):g} {unit}"
    return f"{n} B"


curves["size"] = curves["bytes"].map(p2p_size_label)
# 动态映射和全映射一样快，图上都算开 P2P，悬停时能看到是哪种
curves["series"] = np.where(curves["mode"].str.startswith("P2P"), "开 P2P", "NCCL 默认（退回 SHM）")
color = {"开 P2P": blogfig.COLORWAY[0], "NCCL 默认（退回 SHM）": blogfig.COLORWAY[1]}

platforms = list(dict.fromkeys(curves["platform"]))
nccl_titles = [p.replace(" · ", "，").replace("Xeon Silver ", "Xeon ") for p in platforms]


def nccl_draw(height):
    fig = make_subplots(rows=1, cols=len(platforms), shared_yaxes=True, subplot_titles=nccl_titles,
                        horizontal_spacing=0.03)
    for col, platform in enumerate(platforms, start=1):
        for series, g in curves[curves["platform"] == platform].groupby("series", sort=False):
            fig.add_scatter(
                x=g["bytes"], y=g["busbw"], name=series, legendgroup=series, showlegend=col == 1,
                mode="lines+markers", line={"color": color[series]}, marker={"size": 4},
                customdata=np.stack([g["size"], g["algbw"], g["time_us"], g["mode"], g["driver"]], axis=-1),
                hovertemplate="%{customdata[0]}：busbw %{y:.2f} GB/s，algbw %{customdata[1]:.2f} GB/s，"
                              "%{customdata[2]:.1f} µs<br>%{customdata[3]}，%{customdata[4]}<extra></extra>",
                row=1, col=col,
            )
    ticks = [8, 1 << 10, 1 << 20, 1 << 30]
    fig.update_xaxes(type="log", tickvals=ticks, ticktext=[p2p_size_label(t) for t in ticks],
                     range=[np.log10(5), np.log10(1.6 * (1 << 30))])
    fig.update_yaxes(range=[0, 27])
    fig.update_yaxes(title="busbw（GB/s）", row=1, col=1)
    fig.add_annotation(text="消息大小", x=0.5, xref="paper", y=0, yref="paper", yanchor="top", yshift=-28,
                       showarrow=False)
    fig.update_layout(height=height, legend={"y": 1.12}, margin={"t": 72, "b": 64})
    return fig


blogfig.responsive((640, nccl_draw(380)), (0, blogfig.tabs(nccl_draw(380), nccl_titles, height=440))).show()
```

消息大小为 1 GiB 时，单路 EPYC 4 卡打开 P2P 之后的 busbw 为 24.8–25.1 GB/s，双路 Xeon 8 卡为 20.4 GB/s，都接近 `p2pBandwidthLatencyTest` 测得的单向 P2P 带宽（分别为 25–26 GB/s 和 22.7 GB/s）；而退回 SHM 时，EPYC 只有 2.6–4.6 GB/s，P2P 快 5–10 倍，双路 Xeon 则有 9.9 GB/s，P2P 快一倍。16 KiB 以下的消息由启动延迟决定，4 卡在两种方式下都在 24 µs 左右，8 卡则在 35 µs 左右。All-gather 和 reduce-scatter 的 busbw 与 all-reduce 相差不到 3%。

#### DDP 训练

使用一个 403M 参数的合成 MLP 运行 DDP，每一步需要 all-reduce 1611 MB 的梯度，由 `torchrun` 启动，软件为 PyTorch 2.8 及其自带的 NCCL 2.27.3：

| 平台 | 不开 P2P | busbw | 开 P2P | busbw | 提速 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 单路 EPYC 7302，4 卡 | 1203.7 ms | 2.0 GB/s | 109.5 ms | 22.1 GB/s | 11× |
| 双路 Xeon 4416+，8 卡 | 259.5 ms | 10.9 GB/s | 153.4 ms | 18.4 GB/s | 1.7× |

表中的时间是每个 step 的时间，busbw 则是梯度 all-reduce 的 busbw。EPYC 4 卡不开 P2P 时，按照 2.0 GB/s 的 busbw 计算，同步一次 1611 MB 的梯度就需要 1.2 s，几乎占满了整个 step。

### GDR Mod

使用 GDR 不需要修改 PyTorch 的代码，因为 `torch.distributed` 的 NCCL 后端在建立 communicator 时读取环境变量，是否使用 GDR、使用哪块网卡以及 ring 如何排列都在此时决定。跨机训练时，在启动脚本中加上：

```bash
export NCCL_SOCKET_IFNAME=mce0     # 建连接用的网口
export NCCL_IB_HCA=mlx5_0          # 这个网口对应的 RDMA 设备
export NCCL_P2P_LEVEL=SYS          # 机内走 P2P，见上一节
export NCCL_NET_GDR_LEVEL=SYS      # 跨机走 GDR
export NCCL_ALGO=Ring              # 多机开 P2P 时不用 tree
# export NCCL_IB_TC=106            # 可选：流量进交换机的无损队列
torchrun --nnodes=2 --nproc-per-node=4 \
  --rdzv-backend=c10d --rdzv-endpoint=$MASTER_ADDR:29500 train.py
```

- `NCCL_IB_HCA`：有的主板上另有板载的 Mellanox 网卡，所以 100G 网口对应的设备不一定是 `mlx5_0`，可以用以下命令查询：`for d in /sys/class/infiniband/*; do [ -e $d/device/net/mce0 ] && basename $d; done`。
- `NCCL_NET_GDR_LEVEL`：NCCL 默认只在 GPU 和网卡挂在同一个 PCIe switch 下时才使用 GDR，而在 GPU 和网卡都直连 CPU 的机器上，NCCL 看到的距离是 PHB，因此默认不会使用 GDR。单路 EPYC 设置为 `PHB` 即可，`SYS` 则同样适用于双路机器。
- `NCCL_ALGO=Ring`：2 机 4 卡在打开 P2P 时，NCCL 默认建立 tree，本机的 4 张卡串成一条链，跨机只依靠 GPU0 的一条边，busbw 只有 1.5 GB/s，而强制使用 ring 之后可以达到 5.6 GB/s。不打开 P2P 时，两种算法都在 3.8 GB/s 左右，所以这一问题只在打开 P2P 之后出现。

使用 Slurm 时还需要注意 CPU 的分配：带有 `--exclusive` 而没有指定 `--cpus-per-task` 时，每个进程只绑定到一个硬件线程，2 机 4 卡的 busbw 会下降到 0.69 GB/s，而 `--cpus-per-task` 设置为 2 以上时则恢复正常。

使用 GDR 时，`NCCL_DEBUG=INFO` 的输出中跨机连接显示为 `via NET/IB/0/GDRDMA`，并且带有 `GDR 1`：

```
NCCL INFO Channel 00/0 : 3[3] -> 4[0] [send] via NET/IB/0/GDRDMA
NCCL INFO Connected all rings, use ring PXN 0 GDR 1
```

如果 libcuda 没有打补丁，或者没有设置 `NCCL_NET_GDR_LEVEL`，这里显示的则是 `via NET/IB/0` 和 `GDR 0`，数据经主机内存中转。

#### 单条 100G 链路上的 GDR

在主机内存之间，`ib_write_bw` 可以达到 98 Gb/s，即 100G 的线速；换成显存之后，与网卡位于同一个 IO die 象限的卡同样接近线速，而其他象限的卡则会明显变慢，原因见下文「Rome 的象限」一节。两机各 1 卡的 NCCL all-reduce 在不使用 GDR 时，数据经主机内存中转，busbw 只有 3.3 GB/s，而使用 GDR 时达到 11.1 GB/s，即 100G 理论上限的 89%。

::: {.figure}
![](/figures/c038823cd8d2a7daeee860badf9c781144e6e37d.plotly.json){height=280}

单条 100G 链路上的带宽，GDR 只算和网卡同象限的卡。`ib_write_bw` 的 Gb/s 换算成了 GB/s，横线是几组机器之间的范围。
:::

```{.python .cell-code}
link = pd.read_csv(f"{DATA}/gdr/single_link.csv")
rows = {
    ("ib_write_bw", "主机内存"): "ib_write_bw，主机内存",
    ("ib_write_bw", "同象限的 GPU"): "ib_write_bw，GDR",
    ("NCCL all_reduce 2×1", "不开 GDR"): "NCCL all-reduce，不开 GDR",
    ("NCCL all_reduce 2×1", "同象限的 GPU"): "NCCL all-reduce，开 GDR",
}
stat = link.groupby(["test", "placement"]).gbs.agg(["mean", "min", "max", "count"]).loc[list(rows)]
label = [f"{lo:.2f}" if lo == hi else f"{lo:.2f}–{hi:.2f}" for lo, hi in zip(stat["min"], stat["max"])]

fig = go.Figure(
    go.Bar(
        y=list(rows.values()), x=stat["mean"], orientation="h",
        marker_color=[blogfig.COLORWAY[0] if test == "ib_write_bw" else blogfig.COLORWAY[1] for test, _ in rows],
        error_x={"type": "data", "symmetric": False, "array": stat["max"] - stat["mean"],
                 "arrayminus": stat["mean"] - stat["min"], "thickness": 1.5, "width": 3, "color": "#9c9c9c"},
        text=label, textposition="inside", insidetextanchor="start",
        customdata=np.c_[label, stat["count"]],
        hovertemplate="%{y}：%{customdata[0]} GB/s，%{customdata[1]} 次测量<extra></extra>",
    )
)
fig.add_vline(x=12.5, line_dash="dot", line_color=blogfig.COLORWAY[7])
fig.add_annotation(x=12.5, y=1, xref="x", yref="paper", yanchor="bottom", xanchor="right",
                   text="100G 线速", showarrow=False)
fig.update_xaxes(title="带宽（GB/s）", range=[0, 13.5])
fig.update_yaxes(autorange="reversed", showgrid=False)
fig.update_layout(margin={"t": 40})
fig.show()
```

每台机器 4 张卡时，各项设置的效果如下（all-reduce，1 GiB 消息的 busbw）：

| 配置 | busbw（GB/s） |
| --- | --- |
| 全部默认：机内经主机内存，跨机不用 GDR | 3.61 |
| 只开 GDR | 3.78 |
| 开 P2P 和 GDR，NCCL 默认选 tree | 1.50 |
| 开 P2P 和 GDR，`NCCL_ALGO=Ring` | 5.56 |
| 再调整 ring 的顺序 | 11.99 |

前四行是两台 24G 4090 的 4 卡机，最后一行是一台 48G 4090 机器与一台 24G 4090 机器。只打开 GDR 时几乎没有收益，因为机内经主机内存中转的一段只有 3 GB/s 左右，跨机的带宽再高也会受它限制，只有打开 P2P 之后，网络才成为瓶颈。然而打开 P2P 和 GDR 并使用 ring 之后，busbw 仍然只有 5.6 GB/s，不到线速的一半，其原因在于 EPYC Rome 的 IO die。

#### Rome 的象限

EPYC Rome 的 128 条 PCIe lane 分属 IO die 的四个象限，每个象限在 Linux 中是一个单独的 PCI host bridge，即 `pci0000:00`、`pci0000:40`、`pci0000:80` 和 `pci0000:c0`，所以设备挂在哪个象限，可以从 sysfs 路径的开头看出：

```bash
$ readlink -f /sys/bus/pci/devices/0000:81:00.0
/sys/devices/pci0000:80/0000:80:01.1/0000:81:00.0
```

在 BIOS 默认的 NPS1 模式下，整颗 CPU 只有一个 NUMA 节点，PCI 设备的 `numa_node` 都是 -1，但 `nvidia-smi topo -m` 仍然可以按照 host bridge 区分远近：同一个 host bridge 下为 PHB，跨 host bridge 则为 NODE。下图是一台超微 H12SSL-i 4 卡机的布局，其中网卡和 GPU1 位于 `80` 象限，GPU0 位于 `00` 象限，GPU2 和 GPU3 位于 `c0` 象限。

::: {.figure}
```{=latex}
\begin{tikzpicture}[
  >={Stealth[length=2mm]},
  font=\small,
  quad/.style={draw=black!45, rounded corners=3pt, fill=black!4, minimum width=34mm, minimum height=27mm},
  dev/.style={draw, rounded corners=2pt, minimum width=13mm, minimum height=6.5mm, inner sep=1pt},
  gpu/.style={dev, fill=blue!10},
  nic/.style={dev, fill=orange!25},
  p2p/.style={->, semithick, black!55},
  rdfar/.style={->, very thick, red!75!black},
  rdnear/.style={->, very thick, green!45!black},
  wr/.style={->, very thick, blue!70!black, dashed},
  qlabel/.style={anchor=north east, font=\footnotesize, text=black!60},
]
\foreach \dx/\tag in {0/a, 82/b} {
  \begin{scope}[xshift=\dx mm]
    \node[quad] (q00\tag) at (0, 30mm) {};
    \node[quad] (q40\tag) at (37mm, 30mm) {};
    \node[quad] (q80\tag) at (0, 0) {};
    \node[quad] (qc0\tag) at (37mm, 0) {};
    \node[qlabel] at (q00\tag.north east) {pci0000:00};
    \node[qlabel] at (q40\tag.north east) {pci0000:40};
    \node[qlabel] at (q80\tag.north east) {pci0000:80};
    \node[qlabel] at (qc0\tag.north east) {pci0000:c0};
    \node[font=\footnotesize, text=black!50] at ($(q40\tag) + (0, 4mm)$) {没有 GPU};
    \node[gpu] (g0\tag) at (0, 28mm) {GPU0};
    \node[gpu] (g1\tag) at (0, 5.5mm) {GPU1};
    \node[nic] (n\tag) at (0, -8.5mm) {网卡};
    \node[gpu] (g2\tag) at (37mm, 5.5mm) {GPU2};
    \node[gpu] (g3\tag) at (37mm, -8.5mm) {GPU3};
  \end{scope}
}
% (a) NCCL 默认
\node[anchor=south] at ($(q00a.north)!0.5!(q40a.north) + (0, 2mm)$) {NCCL 默认：0 $\to$ 1 $\to$ 2 $\to$ 3};
\draw[wr] (na.west) -- ++(-9mm, 0) |- node[pos=0.42, right, font=\footnotesize, text=blue!70!black] {收网} (g0a.west);
\draw[p2p] (g0a) -- (g1a);
\draw[p2p] (g1a) -- (g2a);
\draw[p2p] (g2a) -- (g3a);
\draw[rdfar] (g3a) -- node[above, font=\footnotesize, text=red!75!black] {发网，跨象限读} (na);
% (b) 调整后
\node[anchor=south] at ($(q00b.north)!0.5!(q40b.north) + (0, 2mm)$) {调整后：0 $\to$ 2 $\to$ 3 $\to$ 1};
\draw[wr] (nb.west) -- ++(-9mm, 0) |- node[pos=0.42, right, font=\footnotesize, text=blue!70!black] {收网} (g0b.west);
\draw[p2p] (g0b.east) -| (g2b.north);
\draw[p2p] (g2b) -- (g3b);
\draw[p2p] (g3b.west) -- ++(-5mm, 0) |- (g1b.east);
\draw[rdnear] (g1b) -- node[right, font=\footnotesize, text=green!45!black, align=left] {发网\\同象限读} (nb);
\node[anchor=north, font=\footnotesize] at ($(q80a.south)!0.5!(qc0a.south) + (0, -2mm)$) {2 机 $\times$ 4 卡 all-reduce：4.9--5.7 GB/s};
\node[anchor=north, font=\footnotesize] at ($(q80b.south)!0.5!(qc0b.south) + (0, -2mm)$) {2 机 $\times$ 4 卡 all-reduce：10.4--12.0 GB/s};
\end{tikzpicture}
```

一台 H12SSL-i 4 卡机上的两种 ring。灰色箭头是机内 P2P，蓝色虚线是网卡往显存里写（收网），
红、绿箭头是网卡从显存里读（发网）。NCCL 默认让网卡跨象限去读 GPU3，调整后改成读同一象限的 GPU1。
下方的带宽是三组机器实测的范围。
:::

::: {.figure .l-gutter}
![](/figures/0ea53d3e318f46bec9e7aec8974d03e3aaaf24b2.plotly.json){height=250}

`ib_write_bw` 的单向带宽（Gb/s）。接收端是一台 24G 4090 机器，发送端是一台 L40 机器。
:::

```{.python .cell-code}
rw = pd.read_csv(f"{DATA}/gdr/nic_read_write.csv")
sides = ["同象限的 GPU", "跨象限的 GPU"]
grid = rw.pivot(index="write_side", columns="read_side", values="gbps").loc[sides, sides]
short = [s.removesuffix("的 GPU") for s in sides]
scale = [[i / (len(blogfig.SEQUENTIAL) - 1), c] for i, c in enumerate(blogfig.SEQUENTIAL)]

fig = go.Figure(
    go.Heatmap(
        z=grid.values, x=short, y=short, zmin=40, zmax=100, colorscale=scale, showscale=False,
        texttemplate="%{z:.1f}", textfont={"size": 14}, xgap=2, ygap=2,
        hovertemplate="发送端%{x}，接收端%{y}：%{z:.1f} Gb/s<extra></extra>",
    )
)
fig.update_xaxes(title="发送端（网卡读显存）", side="top", showgrid=False)
fig.update_yaxes(title="接收端（网卡写显存）", showgrid=False, autorange="reversed")
fig.update_layout(margin={"l": 8, "r": 8, "t": 56, "b": 8})
fig.show()
```

网卡读取显存时发出的是 non-posted 读请求，每个请求都需要等待 completion 返回才算完成，而同时在途的请求数量存在上限，因此跨象限所增加的往返延迟会直接转化为带宽的损失；网卡写入显存时发出的则是 posted write，无须等待回应，额外的延迟对带宽影响不大。机内 P2P 同样是向对端显存写入，所以跨象限的 P2P all-reduce 仍然可以达到 24 GB/s。用 `ib_write_bw` 将收、发两端分别放在同象限和跨象限的卡上测量，结果与这一机制相符：发送端的卡位于其他象限时，带宽从 88.5 Gb/s 降低到 57.7 Gb/s，并且与接收端的位置无关；而接收端的卡位于其他象限时，带宽只降低到 77 Gb/s。

GDR 的收发对应的正是这两种操作：发送时，网卡读取发送端 GPU 的显存，接收时，网卡写入接收端 GPU 的显存，所以负责发送的卡必须与网卡位于同一个象限。然而 NCCL 无法感知这一点：在 NPS1 下，NCCL 所建立的拓扑中只有一个 CPU，四张卡到网卡的距离一律为 PHB，所以 ring 按照编号排列成「网卡 → GPU0 → GPU1 → GPU2 → GPU3 → 网卡」，由 GPU0 接收、GPU3 发送，而这两张卡都位于其他象限。

#### 调整 ring 的顺序

`NCCL_GRAPH_FILE` 可以直接指定通信图，NCCL 读取之后就会跳过自身的搜索。将与网卡位于同一象限的卡（下文称为近邻卡）放在链的末尾，它就会负责发送；在 H12SSL-i 上，近邻卡是 GPU1：

```xml
<graphs version="1">
  <graph id="0" pattern="4" crossnic="0" nchannels="1" speedintra="12" speedinter="12" latencyinter="0" typeintra="PHB" typeinter="PHB" samechannels="1">
    <channel>
      <net dev="0"/>
      <gpu dev="0"/>
      <gpu dev="2"/>
      <gpu dev="3"/>
      <gpu dev="1"/>
      <net dev="0"/>
    </channel>
  </graph>
  <graph id="1" pattern="1" crossnic="0" nchannels="1" speedintra="18" speedinter="12" latencyinter="0" typeintra="PHB" typeinter="PHB" samechannels="1">
    <channel>
      <net dev="0"/>
      <gpu dev="0"/>
      <gpu dev="2"/>
      <gpu dev="3"/>
      <gpu dev="1"/>
      <net dev="0"/>
    </channel>
  </graph>
</graphs>
```

其中 `pattern="4"` 表示 ring，`pattern="1"` 表示 tree；`channel` 中的第一个 `net` 是接收的一端，最后一个 `net` 是发送的一端，中间是本机 GPU 的顺序。`gpu dev` 使用 `nvidia-smi` 中的编号，与 `CUDA_VISIBLE_DEVICES` 重排之后的 CUDA 编号无关，其余字段则照抄 NCCL 自己导出的通信图。每台机器读取自己的文件，NCCL 再将各台机器的链首尾相接成一个大环，所以两台机器都使用这一份文件时，按照 rank 编号的顺序是 `0 → 2 → 3 → 1 → 4 → 6 → 7 → 5 → 0`。

近邻卡因机器而异，即使是同一款主板，也有网卡插在其他槽位、近邻卡为 GPU3 的机器，因此可以在作业开始时根据 `nvidia-smi topo -m` 的输出现场生成通信图：

```bash
#!/bin/bash
# 用法：make-ring.sh 输出文件
# 网卡取 nvidia-smi topo -m 的 NIC0 那一列；100G 网卡不是 NIC0 的话改 nic_col
out=${1:?}
topo=$(nvidia-smi topo -m)
n=$(grep -cE '^GPU[0-9]+[[:space:]]' <<< "$topo")
nic_col=$((n + 2))
near=$(awk -F'\t' -v c="$nic_col" '/^GPU[0-9]+\t/ && $c ~ /PIX|PXB|PHB/ {sub("GPU", "", $1); print $1; exit}' <<< "$topo")
order="$(seq 0 $((n - 1)) | grep -vx "$near" | tr '\n' ' ')$near"
{
  echo '<graphs version="1">'
  for id in 0 1; do
    if [ $id = 0 ]; then pattern=4 intra=12; else pattern=1 intra=18; fi
    echo "  <graph id=\"$id\" pattern=\"$pattern\" crossnic=\"0\" nchannels=\"1\" speedintra=\"$intra\" speedinter=\"12\" latencyinter=\"0\" typeintra=\"PHB\" typeinter=\"PHB\" samechannels=\"1\">"
    echo '    <channel>'
    echo '      <net dev="0"/>'
    for g in $order; do echo "      <gpu dev=\"$g\"/>"; done
    echo '      <net dev="0"/>'
    echo '    </channel>'
    echo '  </graph>'
  done
  echo '</graphs>'
} > "$out"
```

设置 `NCCL_GRAPH_FILE` 之后，`NCCL_DEBUG=INFO` 输出中 `[send] via NET/IB/0/GDRDMA` 一行的发送方应当是近邻卡，例如 `1[1] -> 4[0]`。

使用这一方法时需要注意两点：

- Graph 文件中列出的 GPU 需要与每个 communicator 实际使用的本机 GPU 一致。如果程序另外建立了只包含部分本机 GPU 的进程组，例如 HSDP 跨机的副本组或者流水线并行的组，NCCL 在初始化这些组时会直接报错，所以这样的程序不应全局设置 `NCCL_GRAPH_FILE`。
- 这一方法只适用于使用 GDR 的情况。不使用 GDR 时，数据经主机内存中转，瓶颈变为 GPU 与主机内存之间的拷贝，此时调整 ring 的顺序会使 busbw 从 3.5 GB/s 降低到 2.3 GB/s。

在三组机器上，由近邻卡负责发送都使 busbw 从 4.9–5.7 GB/s 提高到 10.4–12.0 GB/s，最高达到 100G 线速的 96%。

::: {.figure}
![](/figures/d4022f58589063d173865ee325004736f918067c.plotly.json){height=380}

2 机 × 4 卡 all-reduce 的 busbw（1 GiB 消息），每对机器多次测量取平均，鼠标移上去能看到两台机器各自的 ring。
:::

```{.python .cell-code}
runs = pd.read_csv(f"{DATA}/gdr/allreduce_2x4.csv")
variants = ["NCCL 默认", "近邻卡发网"]
panels = {"开": "开 GDR", "关": "不开 GDR（经主机内存）"}
pairs = list(dict.fromkeys(runs.pair))


def ring_draw(height):
    # 不开 GDR 时只测了两对机器，右边一格窄一些，柱子和左边一样宽
    fig = make_subplots(rows=1, cols=2, shared_yaxes=True, subplot_titles=list(panels.values()),
                        column_widths=[0.6, 0.4], horizontal_spacing=0.05)
    for col, gdr in enumerate(panels, start=1):
        for i, pair in enumerate(pairs):
            g = runs[(runs.gdr == gdr) & (runs.pair == pair)]
            if g.empty:
                continue
            s = (g.groupby("variant").agg(busbw=("busbw", "mean"), n=("busbw", "size"), ring=("ring", "first"))
                 .reindex(variants))
            fig.add_bar(
                x=variants, y=s.busbw, name=pair, legendgroup=pair, showlegend=col == 1,
                marker_color=blogfig.COLORWAY[i], text=[f"{v:.1f}" for v in s.busbw], textposition="outside",
                customdata=np.c_[s.ring, s.n],
                hovertemplate=pair + "，%{x}<br>%{y:.2f} GB/s（%{customdata[1]} 次平均）"
                              "<br>两台的 ring：%{customdata[0]}<extra></extra>",
                row=1, col=col,
            )
    for col in (1, 2):
        fig.add_hline(y=12.5, line_dash="dot", line_color=blogfig.COLORWAY[7], row=1, col=col,
                      annotation_text="100G 线速", annotation_position="top left")
    fig.update_yaxes(range=[0, 14])
    fig.update_yaxes(title="busbw（GB/s）", row=1, col=1)
    fig.update_xaxes(tickangle=0)
    fig.update_layout(height=height, barmode="group", bargap=0.25, legend={"y": 1.14}, margin={"t": 80})
    return fig


blogfig.responsive((520, ring_draw(380)), (0, blogfig.tabs(ring_draw(380), list(panels.values()), height=440))).show()
```

## 总结

解除三项限制之后，4090 48G 最适合的负载是 DiT 的 LoRA 训练：这类负载序列长、计算密集，GEMM 和 attention 都能够充分利用翻倍的 tensor 发射率，48G 显存使 4B 级别的模型在训练时不必重算激活，P2P 和 GDR 则使多卡、多机的梯度同步不再成为瓶颈。在 FLUX.2 klein 4B 上，每张卡每个 epoch 的网络时间从 2.1 小时降低到 56 分钟。其中软件优化部分的收益在 8 卡 4090 48G 训练机的实际训练中同样得到了复现。

其他计算密集的训练任务同样会受益，收益的大小取决于 GEMM 和 attention 在总时间中所占的比例。所需的改动并不多：使用 `torch.compile` 的 max-autotune 模式逐 block 编译模型，并且只将序列维度标记为动态，为 NCCL 设置好 P2P 和 GDR 的环境变量，并且让卡运行在 450 W 的功耗墙上。

推理中的单流 decode 则不在此列。Decode 每生成一个 token 都需要从显存中读取一遍权重和 KV cache，瓶颈在于显存带宽，所以 tensor 发射率的提高无法发挥作用。4090 的显存带宽为 1008 GB/s，不到 RTX 5090（1792 GB/s）的六成，在这类负载上 5090 更有优势。
