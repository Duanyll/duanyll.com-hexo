---
title: 深度学习场景现代内核 NFS 踩坑实战
tags:
  - 指北
  - infra
cover_icons:
  - lucide:hard-drive
  - lucide:network
  - lucide:bug
ai:
  - Claude Opus 5.5
---

## 背景

NFS 可能是 Linux 中部署起来最简单的网络文件系统了。字面上来说，只需要随便找一些 Debian 作为服务端

```bash
apt install nfs-kernel-server
zfs set sharenfs=on tank
```

然后在客户端的 `/etc/fstab` 里加一行


```
192.168.1.100:/tank /mnt/nfs nfs defaults 0 0
```

这就足以让共享文件系统工作起来了，多台机器读写一个挂载点上的文件，就像同一台机器上的不同进程访问同一个目录一样，所有 POSIX 语义都能工作，无论是 `open`、`read`、`write`，还是 `flock`、`fcntl`、`mmap`，各种程序在共享文件系统上跑起来都像是在本地磁盘上跑一样，内核里的客户端和服务端帮我们处理好各种缓存一致性和锁的问题。如果还想让事情变得更美好一些，只需要加上一些调优性能的参数

```
192.168.1.100:/tank /mnt/nfs nfs vers=4.2,nconnect=4,rsize=1048576,wsize=1048576,hard,timeo=600,retrans=2,noatime,nodiratime,_netdev
```

共享文件系统的大厦就此建成，后续的运维只需要修修补补，但天边还有一些乌云：用户开始报告训练任务卡住了，怎么按 `Ctrl+C` 都杀不掉，甚至在一些目录下，连简单的 `git` 和 `ls` 都卡住没有输出…… 于是你运行 `reboot` 重启系统，却等了半个小时还没等到机器能 SSH 连回来，只好打发一个新人去机房按电源按钮。你以为这是偶发的网络问题，结果这种事情每隔两三天都发生一次，甚至有时候一天两次。完全预期不到需要在内核里挖这么深才能解决问题。

## Setup

深度学习实验室的 GPU 集群总是会需要共享文件系统的。用户永远只会自发地把数据复制到能直接挂载的地方，他们会把从网上下载的数据集复制很多份，直到把每一台机器的本地硬盘都塞满为止，而对于真正宝贵的代码和 checkpoint，他们却只会在本地硬盘上保存一份，并在某台计算节点下线两个月后才想起来问 “我的 checkpoint 还在吗？”。文档里的 Guideline 是不足以抵抗人和 Agent 对方便的追求的，用户总是会从可以被直接挂载的地方存取所有类型的数据。因此必须为用户提供一个足够好的默认值，让用户在多数情况下不需要主动为了读取性能而去复制数据集，也不需要手动备份关键数据来防丢失。共享文件系统是解决存储难题的呼之欲出的方案。对于我们十几台计算节点和两三台文件服务器来说，NFS 是最容易部署，不 Overkill 的共享文件系统。ZFS 是全面而靠谱的单机存储池方案。于是我们选择了 ZFS + NFS 作为共享文件系统的基础设施。

我们拆走了计算节点上的大容量本地硬盘，只保留系统盘，主要数据存储都放在文件服务器的 ZFS 池里，硬件配置如下：

![R4300 G3 走线](https://img.duanyll.com/img/23658d65.png)

![R4300 G3 走线](https://img.duanyll.com/img/d5066dff.png)

- HDD 存储服务器（node36）：非常便宜的 H3C R4300 G3 准系统。4U 空间提供 36 个 3.5" 硬盘位，其中 6 个盘位支持 NVMe。LGA 4189 平台对文件服务器绰绰有余，甚至还有机会玩玩一代傲腾内存。盘位可以规划成后置 4 个 2.5'' SATA 盘位装两个 SATA 固态硬盘配 ZFS mirror 做系统盘，前置 3 个 NVMe 作为 3-way mirror ZFS special vdev，3 个 NVMe 做 L2ARC，剩下的 30 个 3.5'' 盘位装机械硬盘做三组 8-10 块盘的 raidz2 vdev，留两块盘做 hot spare。这个方案在冗余方面字面上是非常靠谱，容量也不错的，用 16T 盘可提供总共约 300TB 的可用空间。不过 H3C R4300 G3 是有一些坑的（不靠谱的商家）：
  - 双 HBA 直通卡配置的背板固件问题。这台机器支持使用两张 HBA 直通卡来获得更大的带宽，但双直通卡配置下背板的 SAS Expander 需要不同的固件版本才能正常工作（H3C 官网可以下载），商家可能会给你装错固件，后果是开机 POST 可能卡在某一张直通卡的 92 代码上。其实实际用起来似乎不需要双卡，所以我还是把第二张直通卡退货了。
  - NVMe 盘位的 8654 线缆接线顺序问题。6 个 NVMe 盘位需要 3 条 8654-8i 线，但按照手册，不能按照背板上丝印 1 2 3 号接口接主板的 1 2 3 接口，而是需要交换 1 和 2 的顺序。我手头这台机器商家是按照丝印顺序接的，导致前 4 个 NVMe 盘位不识别。后来我把线缆换了顺序，前 3 个盘位才识别出来。[^1]

[^1]: 出于未知原因没法让第四个 NVMe 盘位正常工作。插在这个盘位上的盘可以被 Linux 识别，但它会产生诡异的 IOMMU DMAR 错误，在 DMA 的内存被释放后控制器仍在 DMA 读写原有的内存地址，导致大量的 DMAR 错误，甚至会非法读写内存导致随机的内存损坏和 Oops，ZFS 会把错误计数算到同一个 VMD 域的其他盘上。Skylake 的 VMD 域下所有盘共享一个 IOMMU Group，所以得不到 IOMMU 的保护。问题没有解决，我放弃了这个盘位只用两块 L2ARC。

![这怎么分得清哪条线接哪个盘位](https://img.duanyll.com/img/40527601.png)

- NVMe 存储服务器（node23）：用一块散装 H12SSL-i 主板搭配拓普龙 2U 24 U.2 机箱和 PCIe 拆分卡搓出来的。但我不建议大家搞这一套，现在这一套在成本上比起 Dell R7525 24 NVMe 准系统优势不大，但搞起来很麻烦。
  - 注意 PCIe 拆分卡需要有时钟分配芯片，有的拆分卡没有时钟分配或者只分了两路，那样就只能认一个盘或者两个盘。还需要注意 8654 的直通和交叉线序对拆分卡和背板是否配套。
  - H12SSL-i 单路 EPYC 能拆分出足够的 PCIe 4.0 x4 通道给 24 块 NVMe。把 4 个 PCIe 4.0 x16 和 2 个 PCIe 4.0 x8 都用上以后，还有主板自带的一个 8654-8i 接口和 2 个 M.2 接口刚好够用，剩一条 PCIe 4.0 x16 接口可以用来插网卡。
  - 然而，手搓的背板方案几乎没法在 OS 里标识清楚哪个物理盘位对应哪个逻辑盘位，背板的定位灯肯定是没法用的，以后有盘坏了要换的时候就有大牢要坐了。所以还是推荐 R7525。

![只有最上面的线能认](https://img.duanyll.com/img/3139f3f4.png)

- 100G 网络：100G 垃圾的边际效用目前处于一个相当甜点的位置。10G/40G 的东西比千兆明显贵不少，而 25G/100G 却不比 10G/40G 贵太多，而且 100G 的 SN2700 实际上比 25G 的 SN2410 更便宜。200G 以上就有一个明显的价格阶梯，用不起了。更关键的是 25G/100G 这一代无论是 Connect-X 4 还是 Connect-X 5 都能用上 mlx5 新驱动了，和 10G/40G 的 mlx4 驱动相比要拟人太多，有积极的支持。
  - 请参阅 [HPE CX555A 固件](./2025-11-26-HPE-cx555a.md) 和 [SN2700 RoCE 配置](./2026-1-19-NFS-Over-RDMA.md#交换机配置)。
  - 咸鱼上买 100G 的 AOC 光纤线似乎水分很大，我从不同商家买了 22 根线只有 14 根能用，CX5 似乎只能认蓝绿色的 Finisar 的 AOC 线，其他几种线都不行，能读出模块的信息但就是不能 Link Up，然而上网查找并没有听说 CX5 有挑模块的名声。也会有的线存在物理损坏，比如四个通道有一个通道的光衰特别明显导致无法 Link Up。相比之下咸鱼上 100 块钱一个的白牌全新 CWDM4 LC 模块就要靠谱的多，两个模块加 LC 线的成本并不比挑出一根能用的 AOC 线贵多少。
  - 如果使用 OCP 3.0 网卡，请特别注意咸鱼上 CX556M 的生产日期和成色，我在一个店家买了 3 块 2020 年 12 月生产的 CX556M，有两块看起来就伊拉克成色，上机后都有 PCIe 缺通道的问题，一块卡降到 x8，另一个降到 x2。换成别的店家买的卡才能稳定工作。

我选择给文件服务器安装 Proxmox VE 而不是 TrueNAS Scale，主要是因为我不喜欢 TrueNAS 那种 “我们概不支持 CLI 管理，请使用 Web UI” 的态度，反正它们都是自带 Web UI，ZFS 和虚拟化的 Debian，Proxmox VE 还有很棒的集群功能。然后我选择在 PVE 的内核上直接运行 ZFS 和 `nfs-kernel-server`，我起初只是觉得 nfsd 是内核态的实现，应该足够靠谱而不必要付出性能代价去隔离它们，但正是这个选择才让我们发现了 NFS 在现代内核下的各种坑。在最近一年的 NFS 实践中我们发现很多类型的问题，有些问题是硬件和成本导致的，有些问题则真的是新版本内核引入的麻烦，下面分类讨论一下。

## 如何发现 NFS 坏了

> 要修好 NFS 首先要能发现 NFS 坏了。

NFSv4 实际上非常复杂，非常的 Stateful，它在客户端和服务端上有多重缓存和状态机机制，可以造成许多有迷惑性的假象。用户观察到的现象可能是训练卡住了，或者只是很慢，GPU 利用率时高时低；有时 `git` 和 `ls` 会卡住，在一些客户端的特定路径上会反复出问题，而用其他计算节点或者其他路径就看似正常。NFS 在元数据和文件内容的读写方向上都有缓存，有时会遇到能写不能读…… 卡住的程序有时用 `ctrl+c` 可以杀掉，有时会带着整个终端没有响应，用户会以为是 SSH 连不上的网络问题。就算工作目录不在 NFS 上，一些程序会根据环境变量读 NFS 上的配置文件，也会因为 NFS 的问题而卡住，而用户会以为是程序本身的问题。总之，文件系统是一切的基础，如果系统里有 NFS，那么总是应该怀疑 NFS 是否出了问题。

最简单的应该记住的命令是 

```
sudo dmesg -T
```

在客户端和服务端上都看看。大多数 NFS 的问题都会在内核日志里留下痕迹，要么是 NFS 客户端直接报错，要么是留下 hung task 的堆栈信息。除了 dmesg 之外，还有许多其他的信息来源（见下文的「更多排查手段」）。

NFS 的「卡住」分为两种，它们的成因和处理方法完全不同，因此首先需要加以区分：

- 客户端日志中出现 `nfs: server X not responding, still trying`，过一段时间之后又出现 `nfs: server X OK`。这说明服务端处理得太慢，请求迟迟得不到回复，等到服务端恢复之后问题就会自行消失，需要排查的是服务端。
- 进程卡在 D 状态，`kill -9` 也无法杀死，日志中只有 hung task 的记录，始终没有出现 not responding。这说明传输层一切正常，请求卡在了客户端内部，并且不会自行恢复，属于客户端会话的故障，后文讨论内核问题的一节针对的就是这种情况。

服务端处理缓慢时，最直接的指标是 I/O 压力，可以通过 `cat /proc/pressure/io` 或者 PVE 面板上的 IO delay 查看。在严重的情况下，IO PSI 会在 60 到 86 之间持续一天以上，在此期间所有客户端都会报告 not responding。进一步使用 `zpool iostat -vl 5` 和 `zpool status -s` 查看每块盘的 IOPS、延迟和慢 I/O 计数，就能够找到拖慢整个存储池的硬盘，下一节将详细讨论这一问题。

查阅日志时需要注意，`journalctl -k` 默认只显示本次开机以来的记录，如果机器重启过，就需要使用 `journalctl _TRANSPORT=kernel` 才能查到之前几次开机的内核日志，否则很容易遗漏大部分的记录。

::: fold
更多排查手段

dmesg 中看不到的卡死：

- hung task 检测会有意跳过可以被 kill 的等待，`kernel/hung_task.c` 中的注释写道 `skip the TASK_KILLABLE tasks -- these can be killed`，而 NFS 中的许多等待恰好属于这一类（`rpc_wait_bit_killable`），因此使用 TCP 传输的 NFS 挂死有时在 dmesg 中不会留下任何记录。
- 每次开机最多只报告 10 条 hung task（`kernel.hung_task_warnings`），因此挂死持续几个小时之后，后续受影响的进程不会再出现在日志中。
- 所以更可靠的方法是直接查找 D 状态的进程：`ps -eo pid,stat,wchan:32,cmd | awk '$2 ~ /D/'`，再通过 `cat /proc/<pid>/stack` 检查调用栈中是否有 nfs、sunrpc 的帧。需要注意的是，被 GPU 驱动锁死的进程同样处于 D 状态，`kill -9` 也同样无效，但它们与 NFS 无关。
- `echo w > /proc/sysrq-trigger` 会把所有 D 状态任务的调用栈一次性写入内核日志。

客户端：

- `/sys/kernel/debug/sunrpc/rpc_clnt/*/tasks`（需要挂载 debugfs）列出了卡在客户端内部的 RPC，会话卡死时常见的状态是 `q:ForeChannel Slot table`（等待 slot）和 `q:delayq`（收到 SEQ_MISORDERED 之后每 15 秒重试一次）。
- `/proc/self/mountstats` 包含每个挂载的 RPC 计数、重传次数和 backlog，其中 `xprt:` 一行显示的是实际使用的传输方式。
- 相关的 tracepoint 包括 `nfs4:nfs4_sequence_done`、`sunrpc:rpc_task_end` 和 `sunrpc:xprt_transmit`，可以使用 `trace-cmd record -e nfs4:nfs4_sequence_done` 这样的命令记录，后文中的 SEQ_MISORDERED 就是通过这种方式发现的。

服务端：

- `/proc/fs/nfsd/clients/*/info` 中记录了每个客户端的地址、session 和 slot 数量。
- 使用 `for p in $(pgrep -x nfsd); do cat /proc/$p/stack; done` 查看 nfsd 线程的状态，如果它们都卡在 `zio_wait`、`cv_wait` 上，说明 nfsd 正在等待磁盘。线程数可以在 `/proc/fs/nfsd/threads` 中查看。

时间对照：

- `dmesg -T` 显示的时间是根据开机时刻推算的，与 journald 的时间可能相差几秒到十几秒，因此跨机器对照时间时应当使用 journald 的时间戳。
- 每秒一行的重试日志会使 journald 在轮转时丢弃同一时期的 hung task 记录。

:::

我们整理了一份 [NFS 日志图鉴](../../wiki/nfs-logs/overview.md)，收录了常见报错的原文和解释。其中许多条目虽然不包含 NFS 关键词，却同样与 NFS 共享文件系统的挂死和性能问题有关，所以只用 `grep` 搜索 NFS 关键词会遗漏不少有用的线索。

## HDD ZFS 池的性能

> 机械硬盘就是有那么慢。比 SSD 慢好几个数量级，这会造成显著的影响

### HDD 到底有多慢

机械硬盘读取一块随机位置的数据时，需要先把磁头移动到对应的磁道上（寻道，耗时 4 到 8 毫秒），再等待盘片转到对应的扇区。7200 转的硬盘旋转一圈需要 8.3 毫秒，平均需要等待半圈，也就是 4 毫秒左右，因此一次随机读取总共需要 8 到 12 毫秒，一块硬盘每秒只能完成 100 到 200 次随机读取，而顺序读取的速度则能够达到 250 MB/s 左右。相比之下，一块企业级 NVMe 固态硬盘每秒能够完成几十万次随机读取，两者相差三个数量级。

组成 raidz2 之后，随机读取的性能也没有明显的改善。raidz 会把每个块切分开来，分散存储在这一组的所有数据盘上，读取时需要等每块盘都转到对应的位置才能把数据拼接起来，所以一组 raidz2 的随机读取 IOPS 大约只相当于一块硬盘。向一组 vdev 中增加硬盘只能提高容量和顺序带宽，要提高 IOPS 就只能增加 vdev 的组数。

以三组 raidz2 组成的存储池为例，其随机读取能力大约为每秒 300 到 600 次，如果训练数据是 100 KB 左右的小图片，存储池能够提供的吞吐量只有 30 到 60 MB/s，冷读一遍包含一百万张图片的数据集需要半个小时到一个小时，而一台 8 卡的机器每秒就能消耗几千张图片。另一方面，100G 网卡每秒能够发送 12 GB 的数据，比存储池的随机读取能力高出两个数量级。

### 但要是更慢恐怕是坏了

以上估算针对的是健康的硬盘，而即将损坏的硬盘还会更慢，并且这种性能下降往往相当隐蔽，主要有两种表现。

第一种表现是长尾 I/O：绝大多数读写请求都能正常完成，但偶尔会有个别命令需要几十秒才能返回，内核日志中会出现 `cmd_age=48s` 这样的记录。由于硬盘本身并没有报告错误，ZFS 会一直等待它完成，而 raidz 的冗余只在 I/O 真正失败时才会发挥作用，所以一块不报错、只是变慢的硬盘会拖慢所在的整组 vdev，进而阻塞等待磁盘的 nfsd 线程，最终使客户端上的进程陷入 D 状态。用顺序读取一个大文件的方式测试这种硬盘，结果往往一切正常，因为读取的扇区不一定涉及损坏的区域；要找出这样的硬盘，需要比较同一组 vdev 中各块硬盘的延迟（`zpool iostat -vl` 或 `iostat -x` 中的 `r_await`），故障硬盘的延迟会比同组的其他硬盘高出几个数量级。

第二种表现是坏块：如果 `smartctl -a` 中的 `Current_Pending_Sector` 和 `Offline_Uncorrectable` 不为 0，说明硬盘上已经存在无法读取的扇区，应当及时更换。

存在故障硬盘时，其他问题都无法有效地排查。故障硬盘拖慢服务端之后，客户端上会出现大量的 RDMA 报错，很容易误导排查的方向，而这些报错中的大部分都源于故障硬盘：将故障硬盘下线之后，所在服务器上的 RDMA 报错从两百多条降到了个位数。出现故障的是一组由 8 块 HC530 14T 组成的 raidz2，几个月内陆续损坏了 5 块。

我确信这一批 HC530 14T 存在批次性的问题（尽管一些 AI 说它检索不到相关的规模性故障报告）。

<!--

我们现在硬盘的主力是希捷银河 Exos 16T，早一点的 X18 用了三年多了没啥毛病，后面的 X20，X24 看着也不错，淘宝上有一些全新东南亚渠道货提供五年店保，价格相当美丽。注意到货读取 SMART 检查一下成色，有问题非全新的可以联系商家换货。

-->

### 碎片文件和 Metadata 危机

![allenai/objaverse-xl 不要在机械硬盘上解压这个数据集！](https://img.duanyll.com/img/dc66a9dc.webp)

一个典型的反例是由 8 块 16T 硬盘组成单组 raidz2 的存储池：所有用户的数据都通过 all squash 映射到同一个 uid，存放在同一个 ZFS 数据集中，最终写入了 1.8 亿个对象，其中两份解压后的 objaverse-xl 就占了一半，此外还有好几份 ImageNet 的副本。这个存储池的空间利用率一度超过 90%，甚至因为写满而报告 ENOSPC，而 ZFS 这种写时复制的文件系统在接近写满时写入性能会急剧下降，单个 I/O 需要等待很长的时间。由于没有划分数据集，要统计每个用户占用的空间和文件数量，就只能遍历整个存储池，一次 `du` 需要运行一个星期，scrub 则需要运行两个星期。

这样的存储池无法原地修复，只能购买新的硬盘重建，重建时应当采用以下的设计：

1. 使用 3 块 NVMe 组成三路镜像作为 special vdev，将元数据和小块都存放在 NVMe 上，这样遍历目录和统计用量都不再需要访问机械硬盘。
2. 为每个用户创建一个 ZFS 数据集，并分别设置 `quota` 和 `userobjquota`，这样每个用户的用量和文件数随时可以查询，NFS 也会把每个数据集的配额透传给客户端，用户自己就能够看到。
3. 停用 all squash，使各计算节点通过 LDAP 获得统一的 uid/gid；迁移期间可以为每个用户的数据集单独设置 all squash，映射到该用户自己的 uid/gid，迁移完成之后再关闭。
4. 启用 block cloning。

block cloning 对深度学习场景尤其有用。coreutils 9 以后的 `cp` 默认调用 `copy_file_range`，NFSv4.2 客户端会把它转换为服务端上的一次 COPY 操作，数据不需要经过网络传输；如果服务端的 ZFS 启用了 block cloning，这次 COPY 又会进一步转换为 block clone，不占用额外的空间，并且在同一个存储池的不同数据集之间同样适用，几十 GB 的 checkpoint 只需要几秒钟就能复制完成。

### HDD 上不值得用 NFS Over RDMA

HDD 和 100G 网络这么慢实在是不能让 RDMA 大人尽兴了。这个存储性能其实 TCP 也能够用，能避免一些 RDMA 独有的麻烦。

两者之间确实存在性能差距。下表是同一台客户端在 `nconnect=4` 的条件下读取同一台全 NVMe 服务器的测试结果：

| | RDMA | TCP |
|---|---|---|
| 单流冷读 | 1.31 GB/s | 1.18 GB/s |
| 8 路 O_DIRECT 读 | 12.0 GB/s | 10.35 GB/s |
| 打满时占用的 CPU | 6.1 核 | 11.4 核 |
| 冷启动 import 一套 Python 环境（31 个包） | 22.5 s | 29.6 s |

RDMA 能够达到 100G 线速的 96%，而 TCP 只能达到 83%，并且在满载时还需要多占用 5 个 CPU 核心，在小文件密集的 import 场景中也会慢 30%，即使把 TCP 的 nconnect 增加到 16 也没有改善。然而对于 HDD 存储池来说，这些差距并没有实际意义，因为 node36 在最繁忙时的出站流量也只有几百 MB/s，距离 10 GB/s 还差一个数量级以上，瓶颈完全在硬盘上。

此外，RDMA 还有一些独有的问题。客户端通过 RDMA 读取数据时，需要先注册一块用于接收数据的内存区域（MR），并把它的 key 发送给服务端，由服务端直接使用 RDMA WRITE 将数据写入这块内存。如果等待回复的进程在此期间被 kill，客户端就会注销这块内存，而服务端的回复只要晚到几毫秒，就会写向一个已经失效的 key，导致两端同时报错：服务端报告 `WC error: 10`（remote access error），客户端报告 `local protection error (0x3a 0x0 0x93)`，随后连接断开并重建。网卡固件的 trace 完整地记录过这一过程的一个实例：一个 Codex 子代理在整个 /home 中使用 `find` 查找 `SKILL.md`，34 秒没有结果就杀死了进程，两端在同一秒开始报错。单独一次这样的错误影响不大，因为连接重建之后请求会被重新发送，但 agent 会频繁地重复这种操作，使连接和 session 始终处于扰动之中。

agent 产生的文件系统负载变化得很快。2026 年上半年的模型倾向于在 /home 和数据盘上大范围地运行 `find`、`rg`，并在等待时间过长时杀死进程，在一次挂死的现场中，64 个 D 状态任务的大部分都是正在排查这一问题的 Claude Code 本身；较新的模型和 harness 已经很少出现这种行为。早期版本的 Codex 还存在一个 bug，会把自己的 SQLite 数据库放在 home 目录中大量读写，在 home 位于 NFS 上时同样会带来很大的负载。

在 TCP 和 RDMA 之间切换或者对比两者的性能时，需要注意 NFS 客户端会合并连接到同一台服务器的挂载。NFSv4.1 客户端使用一个整机统一的身份（client owner）向服务端注册，服务端对同一个身份返回同一个 client ID，因此在建立新的挂载时，如果客户端发现已经存在一个连接到同一台服务器、client ID 也相同的 nfs_client，就会直接复用它，连同其 session 和传输一起。内核源码中的注释对此的说明如下：

> session trunking is just a special subcase of client id trunking. In either case, we want to fall back to using the existing nfs_client.

这一判断只比较服务器和 client ID，与传输协议无关，所以只要这台机器上还存在一个到这台服务器的 RDMA 挂载，之后挂载的 `proto=tcp` 实际使用的仍然是 RDMA，反之亦然。此时挂载参数中指定的协议不会生效，日志中也没有任何提示，例如一个 docker 容器挂载的 RDMA 卷就会使整台机器上的 TCP 挂载都改用 RDMA，测得的「TCP 性能」自然与 RDMA 完全相同。要确认实际使用的传输方式，可以查看 `/proc/self/mountstats` 中的 `xprt:` 一行，或者观察网卡的计数器，因为 RoCE 的流量不经过内核网络栈，不会计入网卡普通的收发字节数。

新内核上的 NFS over RDMA 还有没有 TCP 没有的问题就懒得管了，用 TCP 了事。

### L2ARC 很适合深度学习

深度学习的数据大多是 WORM（Write Once, Read Many）的：数据集在下载和解压之后几乎不再改动，此后每个 epoch、每个作业都要把它从头到尾读取一遍。数据库的访问模式则与此相反，它以小块的随机读写为主，数据不断被改写，热点也一直在变化，缓存中的块很快就会失效，而且数据库自身通常还有一层缓存。对于 WORM 的数据，读缓存几乎不会失效，缓存的效果只取决于工作集能否放得下，而几个 TB 的工作集虽然放不进内存，却完全能够放进几块 NVMe。ZFS 的 L2ARC 正是为此设计的：内存缓存（ARC）中即将被淘汰的块会被写入 L2ARC 设备，之后再次读取时就直接从 NVMe 读取，不再需要访问机械硬盘。

node36 的 HDD 池配置了两块 3.2T 的 P4610 作为 L2ARC，效果非常明显。下图是 node36 的 PVE 监控数据，每个点代表 6 小时的平均值，横轴为出站流量，纵轴为 IO delay：

![](https://img.duanyll.com/img/4cd9b14e.png)

添加 L2ARC 之前，出站流量一旦超过 100 MB/s，IO delay 就很容易升高到 30% 到 40%；添加之后，即使流量达到 500 MB/s，IO delay 也基本保持在 5% 以下。在出站流量超过 100 MB/s 的时段中，IO delay 的平均值从 16.5% 降低到 1.6%，而平均出站流量从 69 MB/s 提高到了 198 MB/s。

从总量上看，这台服务器在开机后的 24 天内，网卡一共发送了 424 TB 的数据，其中 268 TB 是从 L2ARC 读取的，真正落到机械硬盘上的业务读取只有 70 TB 左右，L2ARC 的命中率在三分之二左右。以 DL3DV 数据集为例，它由一万多个 40 到 120 MB 的 zip 文件组成，总计 0.83 TB，一个作业在 44 小时内读取了 15.5 TB，大约每 2.4 小时就读完一遍，而这样的数据集完全能够放进 L2ARC。

## OOM 陷阱

> OOM 并非只是 “杀掉内存占用过多的进程” 那么听起来无害。其实几乎是一种 Undefined Behavior 了，内核可不能保证每次都能完好地恢复回来。

### OOM 之后会发生什么

首先，触发 OOM 的进程和被杀死的进程往往不是同一个。内核在某个进程申请内存失败时才会启动 OOM killer，再按照内存占用选择一个进程杀死，因此日志中标记为 `invoked oom-killer` 的只是恰好在此时申请内存的进程，通常是 containerd、sshd 或者监控的 exporter，而被杀死的才是真正占用大量内存的 python 进程。当 sshd 申请不到内存时，用户看到的现象就是 SSH 无法连接。

其次，swap 会使情况变得更糟，因为只要每一轮回收还能换出几页，内核就不会判定 OOM。在一个作业的 cgroup 被共享内存塞满、swap 又没有限制的实例中，内核扫描了 227 亿个页，只回收了其中的 650 万个，拖延了半个小时才触发 OOM。在此期间，Slurm 需要为新的作业步创建 cgroup，`cgroup_mkdir` 持有全机唯一的 `cgroup_mutex` 陷入了这个 cgroup 的内存回收，15 分钟之后才失败返回，而这 15 分钟内整台机器的 cgroup 操作都在排队等待，导致 systemd 卡住、slurmd 超时，节点最终被 drain。

最后，NFS 客户端上的 OOM 尤其危险，从源码来看，至少存在以下几条导致挂死的路径：

1. 回收内存需要先写回脏页，而 NFS 的脏页需要写回服务端，写回过程中发送 RPC、占用 session 的 slot，以及在会话出现问题时启动恢复线程，都需要分配内存，因此内存越紧张，写回就越慢，内存也就越难以释放。上游修复了其中由 `nfs_release_folio()` 引起的死锁（`cce0be6eb497`，“NFS: Fix a deadlock involving nfs_release_folio()”），其余的环节仍然存在。
2. 等待回写的进程处于 D 状态，SIGKILL 无法唤醒它，所以 OOM killer 即使选中了这样的进程，也无法释放内存，这样的进程可能在 D 状态停留长达 9 个小时。
3. NFS 客户端的恢复线程是由发现错误的进程通过 `kthread_run` 启动的，如果这个进程恰好已经收到了 SIGKILL（来自 OOM killer、`scancel` 或者 agent 杀死进程），`kthread_run` 就会直接返回 `-EINTR`，并在日志中留下一行 `nfs4_schedule_state_manager: kthread_run: -4`，这一轮恢复随之作废，挂载可能从此卡住。
4. 挂载一旦卡住，通常就只能通过 Reset 恢复。

### 跳过正常重启

在 NFS 挂死的机器上，`reboot` 通常无法完成重启：systemd 在关机时需要卸载 NFS，卸载之前需要执行 sync，而 sync 会卡在挂死的 NFS 上，D 状态的进程又无法被杀死，所以关机流程会一直停留在 `Waiting for process: ...`，即使等待半个小时也无法完成。此时应当跳过正常的关机流程：

```bash
# 先把所有 D 态任务的栈打进内核日志，留个现场
echo w > /proc/sysrq-trigger
# 只 sync 本地文件系统，裸 sync 会卡在 NFS 上
findmnt -rn -t ext4,xfs,vfat,zfs -o TARGET | while read m; do sync -f "$m"; done
# 立即重启，不卸载也不 sync
echo b > /proc/sysrq-trigger
```

root 用户写入 `/proc/sysrq-trigger` 不受 `kernel.sysrq` 的限制，这一设置只约束通过键盘和串口触发的 sysrq。网上常见的 REISUB 序列中的 S 会对所有文件系统执行 sync，因此在 NFS 挂死时同样无法使用。

如果用户的 home 目录位于 NFS 上，普通用户通过 SSH 登录时会因为读取 home 目录而卡住，而 root 的 home 目录位于本地磁盘上，所以 root 通常仍然能够登录。

如果 root 也无法登录，就需要借助 BMC。BMC 是服务器主板上一台独立的小型计算机，拥有自己的网口和 IP 地址，在主机死机时仍然能够正常工作，通过它可以远程开关机和复位、在网页中查看主机的屏幕、挂载 ISO 安装系统，以及查看传感器和硬件事件日志。Supermicro 称之为 IPMI，H3C 称之为 HDM，Dell 称之为 iDRAC，HPE 称之为 iLO，它们都属于同一类设备。借助 BMC，管理员不需要前往机房连接显示器或者按下电源键，在命令行中可以使用 `ipmitool` 进行操作：

```bash
ipmitool -I lanplus -H <bmc-ip> -U <user> -f <密码文件> chassis power status
ipmitool -I lanplus -H <bmc-ip> -U <user> -f <密码文件> chassis power reset   # 硬复位
ipmitool -I lanplus -H <bmc-ip> -U <user> -f <密码文件> sol activate          # 串口控制台
```

SOL（Serial over LAN）是由 BMC 转发的串口控制台。要在串口上看到 BIOS 阶段的输出，需要在 BIOS 设置中打开串口重定向；要看到内核日志和 panic，则需要在内核参数中加上 `console=ttyS0,115200`（具体是 ttyS0 还是 ttyS1，取决于 BMC 将哪个串口桥接到了 SOL）。在 SOL 中输入 `~B` 发送 break，再按下一个字母就能触发对应的 sysrq，不过这种方式受到 `kernel.sysrq` 的限制，Debian 和 Ubuntu 的默认值都允许重启（`b`），但不允许打印任务栈（`w`）。

BMC 的用户名不一定是 ADMIN 或 root，即使是同一批机器也可能各不相同，可以在主机上通过 `ipmitool user list 1` 在带内查询。BMC 的网口应当接入隔离的管理网络。

对于 Slurm 节点，机器重新启动之后还需要执行 `scontrol update nodename=<node> state=resume` 恢复节点的状态。

### 防止 OOM

以下措施能够把 OOM 的影响限制在单个作业之内：

- 在 Slurm 中将内存作为可分配的资源，并在 `cgroup.conf` 中设置 `ConstrainRAMSpace=yes`。这样作业在超出自己申请的内存时只会在自己的 cgroup 内触发 OOM，Slurm 节点上也就不再出现全局的 OOM。
- 不为作业分配 swap（`ConstrainSwapSpace=yes`、`AllowedSwapSpace=0`），因为 swap 只会推迟 OOM 的发生，而在推迟的这段时间内整台机器都会受到影响。
- 按照 GPU 的数量按比例分配主机内存，避免单卡作业占用整台机器的内存。
- 在 PVE 这种同时运行虚拟机、ZFS 和 nfsd 的宿主机上，所有虚拟机的固定内存、`zfs_arc_min` 以及宿主机自身的峰值用量之和必须小于物理内存，并且应当关闭 balloon。使用直通设备的虚拟机，其内存是整块锁定的，在宿主机看来，一整台虚拟机就相当于一个无法回收内存的「进程」。
- 及时清理 `/dev/shm`。`/dev/shm` 是基于内存的文件系统，NCCL、PyTorch 等库写入其中的共享内存段在进程被杀死时不会被自动清理，而作业的 cgroup 被删除之后，这部分内存的记账会转移到没有上限的位置，Slurm 无法感知，后续的作业就会遇到难以查明原因的 OOM，因此需要在作业结束之后清理它遗留的临时文件。
- 让容器感知真实的内存上限。在 Slurm + enroot 的环境中，容器内的 `free` 和 psutil 报告的是宿主机的内存，Ray、JVM 等程序按照这一数值规划内存，就会超出 cgroup 的上限，因此需要让容器内能够看到作业真正的 `memory.max`。

## 真正的内核 NFS 坑

以上讨论的问题都源于硬件、存储池的设计和内存管理等外部因素，而 NFS 本身同样存在缺陷：即使排除了所有这些外部因素，客户端仍然会每隔十几个小时到几天陷入一次挂死，其原因在于新版本内核中的 nfsd。

### 无效的改动

下表中的改动各有一定的依据，但都无法消除这类挂死：

| 改动 | 依据 | 改动后再次挂死的间隔 |
|---|---|---|
| 客户端的 rpcrdma 从 DOCA OFED 的 DKMS 版本换回内核自带的驱动 | 换完跑一次冷读，正常 | 4 天 |
| 网卡固件从 16.35.4030 升到 16.35.8002 | release note 里修了 “Stuck CQs”，压测 12 小时没有报错 | 1 天 |
| 内核参数 `iommu=pt` | dmesg 里有 `AMD-Vi: Completion-Wait loop timed out` | 35 小时 |
| nfsd 关闭 splice read | 网上有 ZFS ARC 和 splice 冲突的 issue | 3 天 |
| 服务端关闭 delegation（`fs.leases-enable=0`） | 抓到大量 DELEGRETURN | 5 天 |
| 全部改走 TCP | 避开 RDMA 的 MR 竞争 | 照样挂 |

这类挂死本身的间隔就在十几个小时到四五天之间，因此验证一项修复需要观察显著长于这一间隔的时间，而上表中每一项改动的验证时间都短于这一间隔。

### SEQ_MISORDERED 活锁

这类挂死的典型现场是训练作业在保存 checkpoint 时卡住，并且在关闭委派、使用 TCP 传输的条件下同样会发生。此时客户端的 tracepoint 中会反复出现如下记录：

```
nfs4_sequence_done: error=-10063 (SEQ_MISORDERED) session=0x39186e25 slot_nr=10 seq_nr=1 highest_slotid=0 target_highest_slotid=0
```

客户端每隔 15 秒重发一次同一个 WRITE 请求，而服务端每次都返回 `NFS4ERR_SEQ_MISORDERED`；在服务端一侧可以看到，这个 session 虽然拥有 64 个 slot，其 target 却已经被压低到了 1。

NFSv4.1 使用 session 保证每个请求只被执行一次。每个 session 中有若干个 slot，每个 slot 在同一时间只能承载一个正在传输的请求，请求中携带这个 slot 上递增的序号（seq_nr），而服务端为每个 slot 记录上一次的序号和回复：如果收到相同的序号，说明这是一次重传，服务端就重放缓存的回复；如果收到的序号既不等于上一个序号，也不等于下一个序号，服务端就返回 SEQ_MISORDERED。因此 slot 的数量决定了一个客户端最多能够同时发出多少个请求。

这一问题源于服务端从 6.14 开始引入的动态 slot 机制：

1. nfsd 为 session 的 slot 表注册了一个 shrinker，在内存回收时调低每个 session 的 target slot 数，并通过 SEQUENCE 的回复通知客户端。
2. 客户端收到更小的 target 之后，会释放高位的 slot。
3. 此后遇到突发的写入（例如保存 checkpoint）时，客户端会重新启用高位的 slot，序号从 1 开始，而服务端既没有重置这个 slot，也没有将其标记为可以重新开始，于是认为序号错误，返回 SEQ_MISORDERED。
4. 客户端处理这一错误的代码（`nfs41_sequence_process`）在这种情况下只会等待 15 秒之后重试，而不会重建 session，于是陷入无限循环。
5. WRITE 请求永远无法完成，`close()` 卡在 `nfs_wb_all` 中，进程进入 D 状态。此时服务端本身是健康的，出现故障的只有这一个 session，其他客户端完全不受影响，日志中也没有 not responding 的记录。

触发 shrinker 的条件比缺少内存宽泛得多：PVE 内核中的 ZFS 在扩充 slab 时会尝试申请 order-10（4 MB）的连续物理页，一旦申请失败就会唤醒 kswapd，而 kswapd 每次被唤醒都会依次调用所有已注册的 shrinker，因此即使服务端仍有 62G 的空闲内存，shrinker 也会以每秒数百次的频率被调用。

这种会话活锁不需要重启就能够恢复：在服务端的 `/proc/fs/nfsd/clients/*/info` 中按照地址找到对应的客户端，然后执行：

```bash
echo expire > /proc/fs/nfsd/clients/<id>/ctl
```

服务端会丢弃这个客户端的全部状态，客户端随即重建 session，几秒钟之内就能恢复正常。这一方法只适用于会话活锁；对于服务端 I/O 饱和造成的停顿，nfsd 线程本身卡在读盘上，expire 只会额外增加一轮恢复的负载。

### 哪些内核受影响

本文标题中的「现代内核」，指的是 6.14 及以后版本的服务端内核。动态 slot（按需增长、在内存紧张时缩减）是在 6.14 中合入的，在此之前，slot 的数量在建立 session 时就已经确定。客户端的版本则与此无关，因为客户端处理 `SEQ_MISORDERED` 的代码直到 7.3 都没有变化，升级客户端无法解决这一问题。

- PVE 9 的内核（6.14、6.17、7.0）都受到影响。
- Debian 13 自带的 6.12 不受影响。
- RHEL 10 使用 6.12 内核，但 10.2 将这一特性 backport 了进去，因此同样受到影响。
- TrueNAS 对内核中的 nfsd 几乎没有改动，与上游只相差一行，因此是否受影响只取决于内核版本：TrueNAS 25.10 使用 6.12，不受影响，而 TrueNAS 26 改用了 6.18，同样受到影响。

就这一问题而言，旧版本的内核反而比新版本更加安全：一台运行 5.15 内核并启用了 NFSv4 的 TrueNAS SCALE 服务器在三年间从未出现过这类挂死。

另一个相关的新特性是 6.6 开始 nfsd 会发放写委派（write delegation）。归还委派时会在 `close()` 中触发回写，放大了恢复路径上的扰动，但关闭委派之后挂死仍然会发生，因此写委派的作用是放大扰动，挂死的根源在于动态 slot。

最简单的规避方法是退回 NFSv3，因为 v3 没有 session 机制，这一问题也就无从发生。然而 NFSv3 无法使用前文所述的 server side copy，所以我们仍然选择使用 NFSv4.2。

### 规避补丁

本文采用的规避措施（workaround）是完全关闭动态 slot，恢复 6.14 以前的行为，也就是让 slot 的数量固定为建立 session 时协商的值。所有改动都位于 `fs/nfsd/nfs4state.c` 中，下面的 diff 基于 7.0，也可以直接应用于 6.14 到 6.18：

```diff
diff --git a/fs/nfsd/nfs4state.c b/fs/nfsd/nfs4state.c
--- a/fs/nfsd/nfs4state.c
+++ b/fs/nfsd/nfs4state.c
@@ -1995,28 +1995,13 @@ free_session_slots(struct nfsd4_session *ses, int from)
 static int
 reduce_session_slots(struct nfsd4_session *ses, int dec)
 {
-	struct nfsd_net *nn = net_generic(ses->se_client->net,
-					  nfsd_net_id);
-	int ret = 0;
-
-	if (ses->se_target_maxslots <= 1)
-		return ret;
-	if (!spin_trylock(&nn->client_lock))
-		return ret;
-	ret = min(dec, ses->se_target_maxslots-1);
-	ses->se_target_maxslots -= ret;
-	atomic_sub(ret, &nfsd_total_target_slots);
-	ses->se_slot_gen += 1;
-	if (ses->se_slot_gen == 0) {
-		int i;
-		ses->se_slot_gen = 1;
-		for (i = 0; i < ses->se_fchannel.maxreqs; i++) {
-			struct nfsd4_slot *slot = xa_load(&ses->se_slots, i);
-			slot->sl_generation = 0;
-		}
-	}
-	spin_unlock(&nn->client_lock);
-	return ret;
+	/*
+	 * Never shrink a live session's slot table. The client drops the
+	 * high slots when told to, and when it reuses one later with
+	 * seq_nr 1 the server answers SEQ_MISORDERED, which the client
+	 * retries forever.
+	 */
+	return 0;
 }
 
 static struct nfsd4_slot *nfsd4_alloc_slot(struct nfsd4_channel_attrs *fattrs,
@@ -2197,9 +2182,8 @@ static void free_session(struct nfsd4_session *ses)
 static unsigned long
 nfsd_slot_count(struct shrinker *s, struct shrink_control *sc)
 {
-	unsigned long cnt = atomic_read(&nfsd_total_target_slots);
-
-	return cnt ? cnt : SHRINK_EMPTY;
+	/* Nothing to reclaim: slot tables never shrink. */
+	return SHRINK_EMPTY;
 }
 
 static unsigned long
@@ -4492,7 +4476,12 @@ nfsd4_sequence(struct svc_rqst *rqstp, struct nfsd4_compound_state *cstate,
 	 * fairly quick growth without grossly over-shooting what
 	 * the client might use.
 	 */
-	if (seq->slotid == session->se_fchannel.maxreqs - 1 &&
+	/*
+	 * Never grow either. With shrinking disabled, growth would only
+	 * ratchet up. Keep the slot table at the size negotiated in
+	 * CREATE_SESSION, as before 6.14.
+	 */
+	if (0 && seq->slotid == session->se_fchannel.maxreqs - 1 &&
 	    session->se_target_maxslots >= session->se_fchannel.maxreqs &&
 	    session->se_fchannel.maxreqs < NFSD_MAX_SLOTS_PER_SESSION) {
 		int s = session->se_fchannel.maxreqs;
```

补丁一共修改了三处：

- `reduce_session_slots` 是 shrinker 调低 session target 的函数，修改后直接返回 0，不再缩减任何 slot。
- `nfsd_slot_count` 是 shrinker 的计数回调，返回 `SHRINK_EMPTY` 相当于告诉内存回收机制这里没有可以回收的对象，此后它就不会再调用扫描函数。
- 在 `nfsd4_sequence` 中，客户端一旦用到编号最高的 slot，服务端就会再多分配 20%。关闭缩减之后，增长就变成了只增不减，所以补丁把这个条件也改为恒假，使 slot 表固定在 CREATE_SESSION 协商出的大小。

此外，补丁还包含了上游的修复 `2987838317501`：nfsd 在重放缓存的回复时不应当改动不属于它的 slot，否则并发的重放可能会重复释放内存，导致 panic。这一修复已经标记了 Cc stable，会随后续的稳定版内核发布。

将这一补丁打包成 DKMS 模块安装在两台服务端上之后，这类挂死没有再出现过。读者可以让 AI 参照这一改法，为自己的内核打包相应的 DKMS 模块。

在上游，缩减 slot 时释放仍在使用的 slot 所导致的 use-after-free 已经得到修复（`f5d22e372f4a`），但服务端缩减 slot 所造成的序号不一致仍然存在，客户端在遇到持续的 SEQ_MISORDERED 时也仍然没有恢复的路径。只要 shrinker 仍然被频繁调用，stock nfsd 就会不断地缩减 slot，因此静态 slot 仍然是必要的。

## 结论

这么麻烦，还应该用 NFS 吗？额，那不然用 Ceph 吗？这位更是重量级。三副本至少要三台机器，还要跑 MON 和 MGR，用 CephFS 还得加 MDS。每个 OSD 默认要占 4 GiB 内存，光 node36 那 18 块盘就要 72 GiB，而我们一共只有两三台文件服务器。Lustre 和 GlusterFS 都是古董，PCL 曾经被 Lustre 狠狠坑了一把。BeeGFS、JuiceFS、RustFS 要么只是胶水，要么 license 不友好。总之其实没得选，对十几台节点的规模，ZFS + NFS 仍然是最省事的方案。

应该跟进新内核吗？本文的两个问题都来自服务端的新特性，写委派是 6.6 引入的，动态 slot 是 6.14 引入的，而运行 5.15 内核的 TrueNAS 两者都没有，三年间从未出现过这类问题；另一方面，[1 月的文章](./2026-1-19-NFS-Over-RDMA.md)中把 Ubuntu 22.04 客户端的内核从 5.15 升级到 6.8，正是为了获得大量 NFS 相关的修复。因此客户端应当跟进较新的内核，而服务端在使用 6.14 及以后的内核时，需要关闭动态 slot，并对 nfsd 新引入的特性保持谨慎。

好在现在有 AI 的帮助。本文涉及的排查中，大部分命令由 Claude Code 和 Codex 执行，排查记录也由它们撰写，累计三十多万字。比对上游和各个发行版的内核源码、通过 tracepoint 和网卡固件的 trace 记录现场、打包 DKMS 模块，这些以往需要花费大量时间的工作，现在都能够按需完成。自己动手，丰衣足食。