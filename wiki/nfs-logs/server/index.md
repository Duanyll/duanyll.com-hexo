---
title: NFS 日志图鉴 - 服务端 nfsd 与 ZFS
layout: wiki
wiki: docs-nfs-logs
order: 1005
---

这一页是服务端的日志。服务端是 PVE 9 上的 knfsd，内核 6.17 和 7.0。还有一台 5 月退役的 TrueNAS SCALE，内核 5.15。存储都是 ZFS。客户端看到 [B1](./client#b1) 的 not responding 时，原因基本都在这一页。

## D1 nfsd D 在 `zio_wait` ← `zfs_read` ← `nfsd_splice_read` {#d1}

```text
# /proc/<pid>/stack，node11，2026-04-25，摘自当时的记录。64 个 nfsd 里有 32 个是这个栈
[<0>] __cv_timedwait_io+0x19/0x30 [spl]
[<0>] zio_wait+0x146/0x2f0 [zfs]
[<0>] dmu_buf_hold_array_by_dnode+0x47f/0x730 [zfs]
[<0>] dmu_read_uio_dnode+0x6b/0x170 [zfs]
[<0>] dmu_read_uio_dbuf+0x26/0x40 [zfs]
[<0>] zfs_read+0x4de/0x670 [zfs]
[<0>] nfsd_splice_read+0x119/0x130 [nfsd]
[<0>] nfsd4_encode_splice_read.isra.0+0x63/0x120 [nfsd]
[<0>] nfsd4_proc_compound+0x1da/0x770 [nfsd]
[<0>] svc_process+0x136/0x1f0 [sunrpc]
[<0>] nfsd+0x90/0xf0 [nfsd]
```

nfsd 线程都在等 ZFS 从盘上读数据。我们见过三次：

1. node11（PVE 9，6.17）：8 块 HDD 的 raidz2 里，有一块盘已经 FAULTED，但还在接收 I/O，单条 I/O 能拖到 48 秒（[E2](./disk#e2)）。
2. 9/13 node36（PVE 9，7.0）：64 个 nfsd 全部 D 态，栈是 `nfsd4_encode_read_plus` → `nfsd_splice_read` → `zfs_read` → `dmu_buf_hold_array_by_dnode` → `cv_wait`。原因是平均 60 KB 的随机小读打在 recordsize=1M 的 raidz2 上，每次都要从所有数据盘拉起整条 1M 记录。两组 raidz2 的随机读能力大约只等于两块盘，再叠上月度 scrub，就打满了。
3. 旧 TrueNAS：16 个 nfsd 全部 D 态，写路径上是 `dmu_tx_wait`、`dnode_hold_impl`。这是写事务分不到空间，当时 hot1 池 97.8% 满。

TCP 客户端这时只看到 [B1](./client#b1)。RDMA 客户端的 60 秒超时会先拆连接，迟到的回复撞上作废的 rkey，就变成了 [A1](./rdma#a1)、[A2](./rdma#a2)。

排查时看 `/proc/pressure/io`、`zpool iostat -vl` 和单盘的 cmd_age。scrub 可以用 `zpool scrub -p` 暂停，之后从断点继续。热点数据集可以挪到节点本地的 scratch。如果是 `dmu_tx_wait`，就腾空间，把池降到 80% 以下。我们后来给 node36 加了 L2ARC，同样的负载下 I/O 压力降了一个数量级。

## D2 `zed: ... class=deadman pool=...` {#d2}

```text
Apr 30 15:32:07 truenas zed[2028429]: eid=25159 class=deadman pool='cold1' vdev=e8b13ae6-9619-4691-9fab-fa24427b44bf size=4096 offset=10613032730624 priority=2 err=0 flags=0x180880 bookmark=0:0:0:0
Apr 30 15:32:07 truenas zed[2028431]: eid=25156 class=deadman pool='cold1' vdev=ccc3cad5-be74-4b57-bb97-28987a3ff6aa size=4096 offset=11644571742208 priority=2 err=0 flags=0x180880 bookmark=0:0:0:0
```

来自旧 TrueNAS SCALE 22.12（内核 5.15，ZFS 2.1），cold1 是 8 块 16T 盘组成的 raidz2。3/12 到 4/30 一共 25,885 次，其中 24,213 次集中在 3/14 01:19 到 02:51 之间，8 块盘每块约 3000 次。

某个 I/O 在队列里超过 `zfs_deadman_synctime_ms`（600 秒）还没完成，就会记一次。8 块盘均匀出现，说明是整个池停滞了：txg_sync 落后，队列整体积压。如果集中在一块盘上，才是那块盘的问题。这台机器的根源是池太满（cold1 84%，hot1 98%）、碎片多、内存紧张，8 块盘的 SMART 全部干净。客户端都走 TCP，只觉得慢。

deadman 事件不进 dmesg，只在 zed 的日志和 `zpool events` 里。可以把 `zpool events | grep -c deadman` 接进监控。

## D3 `INFO: task txg_sync:N blocked for more than 120 seconds.` {#d3}

```text
Jun 25 00:08:30 truenas kernel: INFO: task txg_sync:6094 blocked for more than 120 seconds.
Jun 25 00:08:30 truenas kernel: task:txg_sync        state:D stack:    0 pid: 6094 ppid:     2 flags:0x00004000
Jun 25 00:08:30 truenas kernel: Call Trace:
Jun 25 00:08:30 truenas kernel:  arc_read+0x1eb/0x1400 [zfs]
Jun 25 00:08:30 truenas kernel:  ? arc_evict_cb_check+0x10/0x10 [zfs]
Jun 25 00:08:30 truenas kernel:  spa_sync_iterate_to_convergence+0x11f/0x1e0 [zfs]
Jun 25 00:08:30 truenas kernel:  spa_sync+0x2e9/0x5d0 [zfs]
Jun 25 00:08:30 truenas kernel:  txg_sync_thread+0x295/0x350 [zfs]
```

TXG 同步线程等 I/O 超过了 120 秒，池的写入在停滞，所有同步写和 COMMIT 都排在后面。TrueNAS、node11 和 node36 上都有。node36 在 5/14 到 5/18 之间报了 10 次，那时正在迁入 cold1 的数据，又在跑 scrub，栈顶是 `__cv_timedwait_common` → `io_schedule_timeout`。5/12 node36 导入 cold1 时还出过 `INFO: task zpool:N blocked`，栈是 `taskq_wait` → `vdev_load` → `spa_import`，这是大池导入的正常现象。

偶发一次、随后恢复，说明是负载问题（scrub、迁移、池太满）。如果一直在报，就要查盘了。

## D4 `rpc-srv/tcp: nfsd: ... shutting down socket` {#d4}

```text
Jun 30 01:41:03 truenas kernel: rpc-srv/tcp: nfsd: sent 596624 when sending 1048704 bytes - shutting down socket
Jul  7 20:15:15 truenas kernel: rpc-srv/tcp: nfsd: got error -104 when sending 112 bytes - shutting down socket
2026-05-12T21:04:15+08:00 villa-Super-Server-36 kernel: rpc-srv/tcp: nfsd: got error -32 when sending 20 bytes - shutting down socket
```

nfsd 往 TCP socket 里写回复，没写完，就直接关掉了连接：

- `sent X when sending Y`：一个 1 MiB 的 READ 回复只发出去了一部分；
- `-104`（ECONNRESET）：客户端先断开了；
- `-32`（EPIPE）：连接已经关了。

客户端会重连并重发。单次出现是自愈的扰动。成片出现，说明服务端回复太慢，客户端在超时重连。node36 的那几次都在 5/12 21:04:15 前后，也就是 cold1 的 IP 切过来、nfsd 刚启动的那一秒。

## D5 `INFO: task nfsd:N blocked` 在 `zil_commit_impl` {#d5}

```text
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel: INFO: task nfsd:8141 blocked for more than 122 seconds.
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:       Tainted: P           OE       7.0.14-25-pve #1
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel: task:nfsd            state:D stack:0     pid:8141  tgid:8141  ppid:2      task_flags:0x280140 flags:0x00080000
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel: Call Trace:
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  <TASK>
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  __schedule+0x448/0x1670
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  schedule+0x27/0xb0
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  cv_wait_common+0x10a/0x140 [spl]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  ? __pfx_autoremove_wake_function+0x10/0x10
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  __cv_wait+0x15/0x30 [spl]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  zil_commit_impl+0x305/0x1750 [zfs]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  zil_commit_flags+0x54/0x180 [zfs]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  zil_commit+0x13/0x20 [zfs]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  zfs_fsync+0x87/0x130 [zfs]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  zpl_commit_metadata+0x63/0xa0 [zfs]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  commit_metadata.isra.0+0x34/0x60 [nfsd]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  nfsd_create_setattr+0x96/0x160 [nfsd]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  nfsd4_open+0xbfa/0xe30 [nfsd]
2026-11-08T09:42:44+08:00 villa-Super-Server-36 kernel:  nfsd4_proc_compound+0x3ca/0x7e0 [nfsd]
```

服务端 node36（PVE 9，7.0.14），hybrid 池月度 scrub 期间出现，之后自愈了。这是一个带创建的 OPEN：nfsd 创建文件以后，要先把元数据同步提交（`commit_metadata` → `zfs_fsync` → `zil_commit`），才能回复客户端。ZIL 的写被 scrub 和读负载挤在后面，于是 nfsd 在这里等了两分钟以上。客户端看到的是创建文件卡住。

## D6 `nfsd invoked oom-killer` {#d6}

```text
2026-11-08T18:00:13+08:00 villa-Super-Server-36 kernel: nfsd invoked oom-killer: gfp_mask=0x100cc0(GFP_USER), order=0, oom_score_adj=0
2026-11-08T18:00:14+08:00 villa-Super-Server-36 kernel: oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=/,mems_allowed=0-1,global_oom,task_memcg=/qemu.slice/175.scope,task=kvm,pid=10725,uid=0
2026-11-08T18:00:14+08:00 villa-Super-Server-36 kernel: Out of memory: Killed process 10725 (kvm) total-vm:56918948kB, anon-rss:54516464kB, file-rss:2232kB, shmem-rss:84kB, UID:0 pgtables:107644kB oom_score_adj:0
```

node36（PVE 9，7.0）同时是 NFS 服务端和虚拟机宿主，没有 swap。nfsd 只是恰好触发这次内存分配的那个进程。全局 OOM 挑了占用最大的进程，也就是一台 52 G、VFIO 直通的虚拟机。被杀的是虚拟机，NFS 本身没事。

账算不过来的原因是：直通 VM 的内存全部被钉死，没有 swap，匿名页回收不了，`zfs_arc_min` 不让 ARC 再缩，内核侧的 slab 又在半小时内多出约 29 G。超融合主机要按峰值记账：直通 VM、其他不可回收的内存、`zfs_arc_min`、非 ARC 的内核内存峰值，加起来要小于物理内存。OOM 的更多例子见[这篇文章](../../_posts/tech/2026-12-1-NFS-Saga.md#oom-陷阱)。

## D7 nfsd 在 `reconnect_path` → `zfs_get_name` 里空转 {#d7}

这一条没有任何日志，dmesg 是干净的。7/07 node36（PVE 9，7.0.14）重启后的几个小时里，SysRq-l 的每核回溯显示 nfsd 线程都停在同一串帧上：`nfsd4_putfh` → `exportfs_decode_fh_raw` → `reconnect_path` → `zpl_get_name` → `zfs_get_name` → `zap_value_search` → `zap_cursor_retrieve` → `fzap_cursor_retrieve` → `zap_entry_read_name`。

客户端拿着文件句柄来访问（PUTFH），服务端 dcache 里没有对应的 dentry，因为刚重启，缓存是冷的。exportfs 要把这个 dentry 接回目录树，`zfs_get_name` 用 object id 反查文件名，在一个有上百万条目的 fat-ZAP 目录里线性扫描。每个操作都扫一遍目录，每秒 297 个 compound 就把 16 个 nfsd 线程全部占满，112 个核里有 96 个闲着。dcache 热起来以后，吞吐回到每秒约 2 万个 compound。

这是自愈的停顿，但每次重启都会再来一遍，换 NFSv3 也一样。我们把 nfsd 线程从 16 加到了 64。根治是把上百万条目的目录拆开。

## D8 `mm_vmscan_wakeup_kswapd` order=10，来自 `spl_kmem_cache`：ARC 贴在 c_min {#d8}

这一条没有日志行。9/13 我们在 node36 上开了 20 秒 `mm_vmscan_wakeup_kswapd` tracepoint，抓到 38 次，全部来自 `spl_kmem_cache` 线程，字段是 `nid=0 order=10 gfp_flags=GFP_ATOMIC|__GFP_HIGHMEM|__GFP_NOWARN`。同期 arcstats 的 `memory_indirect_count` 60 秒涨了 34366，`c` 同期下降了 606 MB。

环境是 node36，PVE 9，7.0，ZFS 2.4.3-pve1，`zfs_arc_max` 64 G，`zfs_arc_min` 0，`zfs_arc_shrinker_limit=0`，空闲内存 60 G 以上。

过程是这样的：

1. SPL 给大对象的 kmem cache（`zio_buf_comb_*`，48K 到 1M）扩 slab 时，会先试着要一块 order-10（4 MiB）的连续页，带着 `__GFP_NOWARN`，失败了就退回去要零散的页。
2. node0 上没有 order-9、order-10 的空闲块，所以每次都失败，每次都唤醒 kswapd。
3. kswapd 对每个 memcg 跑一遍 shrink_slab，ARC 的 shrinker 没有上限，一路压低 arc target。

结果 ARC 整周停在 7 到 16 G，`zfs_arc_max` 没有任何作用，而 `pgscan_kswapd` 几乎不动：kswapd 几乎不扫 LRU，只是在调 shrinker。

这是服务端的慢性问题，会让每次 I/O 饱和都更严重。空闲内存再多也会发生。这种情况下，ARC 的实际大小由 `zfs_arc_min` 决定，我们后来直接把它设成了 64 G。kswapd 调的是所有注册的 shrinker，nfsd 6.14 起注册的会话 slot shrinker 也在其中，见 [B4](./client#b4)。

## D9 `BUG nfsd_file (Tainted: ...): Objects remaining on __kmem_cache_shutdown()` {#d9}

```text
2026-04-24T20:36:10+08:00 villa-Super-Server-23 kernel: BUG nfsd_file (Tainted: P           OE      ): Objects remaining on __kmem_cache_shutdown()
2026-04-24T20:36:10+08:00 villa-Super-Server-23 kernel:  nfsd_file_cache_shutdown+0x94/0x190 [nfsd]
2026-03-12T16:40:22+08:00 villa-Super-Server-11 kernel: CPU: 20 UID: 0 PID: 2992624 Comm: nfsdctl Tainted: P    B      O        6.17.4-1-pve #1 PREEMPT(voluntary) 
2026-03-12T16:40:22+08:00 villa-Super-Server-11 kernel: kmem_cache_destroy nfsd_file: Slab cache still has objects when called from nfsd_file_cache_shutdown+0x94/0x190 [nfsd]
```

服务端 PVE 9（6.17）停 nfsd 的时候，nfsd_file 缓存里还有对象没释放，`kmem_cache_destroy` 报 BUG，并附带一串 WARNING。每次都出现在停 nfs-server、准备重启的那一秒，由 nfsdctl 触发，一次打十几份。它发生在关闭路径上，机器随即重启，没有后果。Tainted 里的 B 就是它自己留下的。这是良性噪声。

## D10 `/proc/fs/nfsd/clients/*/info`：服务端眼里的挂死客户端 {#d10}

```text
# node23 看 node33，2026-06-12 第一次挂死期间，摘自当时的记录，其余字段省略
...
callback state: DOWN
...
session slots: 1107
# node36，2026-07-07，打了禁止缩减 slot 的补丁之后
...
session target slots: 1217
```

这是诊断信息，内核不会主动打印。6/12 那次，租约几秒前刚续过，说明客户端还在正常发 SEQUENCE。callback DOWN 说明 backchannel 断了（[B10](./client#b10)）。1107 个 slot 被永远回不来的请求占着，客户端那边有 130 个任务在等 slot（[B2](./client#b2)）。服务端什么都不缺，问题卡在客户端。

`session target slots: 1217` 是另一回事。6.14 起会话 slot 是动态的，客户端用满时会增加。我们禁止缩减以后，slot 只增不减，几个重负载的客户端涨到了 1217（默认是 64）。

如果确认是 [B4](./client#b4) 的 SEQ_MISORDERED 活锁，就在服务端对这个客户端执行 `echo expire > /proc/fs/nfsd/clients/<id>/ctl`。
