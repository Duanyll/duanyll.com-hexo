---
title: NFS 日志图鉴 - IOMMU
layout: wiki
wiki: docs-nfs-logs
order: 1007
---

这一页只有一条。它和 NFS 挂死同时出现过，但两者没有关系。

## F1 `AMD-Vi: Completion-Wait loop timed out` {#f1}

```text
2026-05-28T21:45:06+08:00 villa-Super-Server-33 kernel: AMD-Vi: Completion-Wait loop timed out
2026-05-28T23:22:25+08:00 villa-Super-Server-33 kernel: AMD-Vi: Completion-Wait loop timed out
```

开机时的 IOMMU 模式，以及加上 `iommu=pt` 之后的样子（摘自当时的记录）：

```text
iommu: Default domain type: Translated
iommu: Default domain type: Passthrough (set via kernel command line)
```

客户端是 node33，双路 EPYC 9654（Genoa），Debian 13，6.12.85，IOMMU 处于全翻译模式。5/19 到 5/28 之间出现了 11 次，和 [A1](./rdma#a1) 交替出现。同款 CPU 的 node34（Ubuntu 6.8）从没打过，单路 7002 的 node35、node23 也没有。

AMD IOMMU 的命令队列在规定时间内没有完成 completion-wait，它通常跟在一批 invalidation 后面。这在 node33 上是个真问题，但和 NFS 挂死无关：加了 `iommu=pt` 之后它归零了，A1 和挂死却在 35 小时后照样复发。

处理办法是加内核参数 `iommu=pt`。IOMMU 保持开启，主机自己的设备走 identity 映射，设备直通不受影响。不要用 `amd_iommu=off`。
