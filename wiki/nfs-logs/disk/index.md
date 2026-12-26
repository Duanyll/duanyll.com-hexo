---
title: NFS 日志图鉴 - 硬盘
layout: wiki
wiki: docs-nfs-logs
order: 1006
---

这一页是 node11 上 cold2 池的坏盘日志。cold2 是 8 块 WDC Ultrastar HC530（WUH721414ALE6L4）组成的 raidz2，这批盘前后坏了 5 块。盘坏着的时候，NFS 和 RDMA 上的其他信号都不可信，所以排查别的问题之前要先把盘修好。

## E1 `critical medium error` / `Sense Key : Medium Error` {#e1}

```text
2026-04-20T16:46:59+08:00 villa-Super-Server-11 kernel: sd 8:0:4:0: [sde] tag#21 Sense Key : Medium Error [current] [descriptor] 
2026-04-20T16:46:59+08:00 villa-Super-Server-11 kernel: sd 8:0:4:0: [sde] tag#21 Add. Sense: Unrecovered read error
2026-04-20T16:46:59+08:00 villa-Super-Server-11 kernel: critical medium error, dev sde, sector 27344747576 op 0x0:(READ) flags 0x80700 phys_seg 1 prio class 2
2026-04-25T11:04:32+08:00 villa-Super-Server-11 kernel: sd 0:0:4:0: [sde] tag#2709 Sense Key : Medium Error [current] [descriptor] 
2026-04-25T11:04:32+08:00 villa-Super-Server-11 kernel: sd 0:0:4:0: [sde] tag#2709 Add. Sense: Unrecovered read error
2026-04-25T11:04:32+08:00 villa-Super-Server-11 kernel: sd 0:0:1:0: [sdb] tag#7427 Sense Key : Medium Error [current] [descriptor] 
2026-04-25T11:04:32+08:00 villa-Super-Server-11 kernel: sd 0:0:1:0: [sdb] tag#7427 Add. Sense: Unrecovered read error
```

盘读不出这个扇区。日志里还常跟着 `Buffer I/O error on dev sdX9, logical block N, async page read`。sdX9 是 ZFS 在盘尾建的 8 MiB 保留分区，ZFS 自己不读它，但每次开机扫分区表都会撞上同一个坏扇区，所以重启后立刻冒出一串 medium error。这对池没有影响，它说明的是这块盘在坏。

看到它就排期换盘。`zpool clear` 只清计数器，什么也修不好。

## E2 `FAILED Result: hostbyte=DID_SOFT_ERROR driverbyte=DRIVER_OK cmd_age=48s` {#e2}

```text
2026-04-25T14:16:23+08:00 villa-Super-Server-11 kernel: sd 0:0:4:0: [sde] tag#9404 FAILED Result: hostbyte=DID_SOFT_ERROR driverbyte=DRIVER_OK cmd_age=48s
2026-04-25T14:16:23+08:00 villa-Super-Server-11 kernel: sd 0:0:4:0: [sde] tag#9403 FAILED Result: hostbyte=DID_SOFT_ERROR driverbyte=DRIVER_OK cmd_age=45s
2026-04-25T14:16:23+08:00 villa-Super-Server-11 kernel: sd 0:0:4:0: [sde] tag#9402 FAILED Result: hostbyte=DID_SOFT_ERROR driverbyte=DRIVER_OK cmd_age=48s
2026-04-25T14:16:23+08:00 villa-Super-Server-11 kernel: sd 0:0:4:0: [sde] tag#9401 FAILED Result: hostbyte=DID_SOFT_ERROR driverbyte=DRIVER_OK cmd_age=48s
```

一个 SCSI 命令在盘里耗了四十多秒才以失败返回，这段时间盘在内部反复重试。这时 sde 已经被 ZFS 标成 FAULTED，但还没有被 offline，仍在接收读请求（[E3](#e3)）。更早退役的一块盘，3/08 单日就有 20 次 cmd_age 在 25 到 52 秒之间。

更麻烦的是那些 25 到 29 秒之后成功返回的命令。它们低于 SCSI 的 30 秒超时，也低于 ZFS 30 秒的 slow I/O 阈值，SCSI、ZFS、nfsd 三层都不打日志，但 nfsd 已经在 `zio_wait` 里睡了半分钟（[D1](./server#d1)）。RDMA 客户端照样在 60 秒时拆连接，于是出现 [A1](./rdma#a1)、[A2](./rdma#a2)。盘的日志完全干净、RDMA 却在报错，这两件事可以同时成立。

找这种慢盘，用 `/proc/diskstats` 里的读耗时除以读次数，正常的 HDD 在几毫秒，慢盘能到秒级。smartd 第一次报 pending 就该排期换盘（[E4](#e4)），不要等到出现 medium error 和 cmd_age。

## E3 `zpool status` 里的 FAULTED 和 `ereport.fs.zfs.delay` {#e3}

```text
# zpool status local-zfs，摘自当时的记录
    ata-WDC_WUH721414ALE6L4_9RHR1LAC   FAULTED      4    21     0  too many errors
```

4/25 14:16:24，`zpool events` 里记下了这块盘最后一条 `ereport.fs.zfs.delay`。

FAULTED 的盘在管理员 `zpool offline` 之前，ZFS 还会给它发读请求，`zpool iostat -v` 里能看到它还有 84 r/s。offline 之后 status 仍然显示 FAULTED，因为 FAULTED 的优先级比 OFFLINE 高。要判断 offline 是否生效，看 iostat 里这块盘的 I/O 是否归零。不要为了让显示变成 OFFLINE 去 `zpool clear`，那可能把盘重新打开，I/O 又送回去。

`ereport.fs.zfs.delay` 只在 I/O 完成、且超过 `zfs_zio_slow_io_ms`（30 秒）时才记录，所以 [E2](#e2) 说的那种 29 秒的慢 I/O 不会留下事件。`zpool events` 只保留当前这次开机的事件。

## E4 smartd：`Currently unreadable (pending) sectors` {#e4}

```text
2026-02-19T17:13:50+08:00 villa-Super-Server-11 smartd[3179]: Device: /dev/sde [SAT], 16 Currently unreadable (pending) sectors
2026-02-19T17:13:50+08:00 villa-Super-Server-11 smartd[3179]: Device: /dev/sde [SAT], 2 Offline uncorrectable sectors
2026-02-19T17:43:50+08:00 villa-Super-Server-11 smartd[3179]: Device: /dev/sde [SAT], 40 Currently unreadable (pending) sectors (changed +24)
2026-02-19T17:43:50+08:00 villa-Super-Server-11 smartd[3179]: Device: /dev/sde [SAT], 5 Offline uncorrectable sectors (changed +3)
2026-04-24T00:29:10+08:00 villa-Super-Server-11 smartd[3026]: Device: /dev/sde [SAT], 56 Currently unreadable (pending) sectors
2026-04-24T00:29:10+08:00 villa-Super-Server-11 smartd[3026]: Device: /dev/sde [SAT], 17 Offline uncorrectable sectors
```

盘自己报告有读不出的扇区在等重映射。node11 的 sde 2/19 第一次报 16 个 pending，半小时后涨到 40 个。到 4/25 被 ZFS 标成 FAULTED，中间过了两个月。这期间 smartd 每半小时报一次，两个月一共 2879 条告警，dmesg 里一条报错都没有，也没有人去看 smartd 的日志。

smartd 的告警要接到真有人看的渠道上。第一次报 pending 就排期换盘。
