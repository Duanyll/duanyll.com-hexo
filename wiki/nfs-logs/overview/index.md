---
title: NFS 日志图鉴 - 总览
layout: wiki
wiki: docs-nfs-logs
order: 1001
---

这里收集了我们集群 2026 年排查 NFS 客户端挂死时见过的内核日志，每条附原文和简短的分析。排查经过和结论写在[这篇文章](../../_posts/tech/2026-12-1-NFS-Saga.md)里。我们的很多报错在网上搜不到一模一样的，所以单独整理出来，给搜到同一行报错的人参考。

## 环境

- 客户端十多台，一直有机器在上架、下架。我们重点讨论的是 Debian 13 和 PVE 9 系列的高版本内核（6.12、6.17、7.0）。少数日志来自 Ubuntu 22.04 的 6.8 内核（node32、node34 这些老节点），条目里会注明。
- NFSv4.2。起初走 RoCEv2（ConnectX-5），6 月以后逐步改走 TCP。
- 服务端是 PVE 9 上的 knfsd，存储是 ZFS：
  - node36：主存储，192.168.6.136。5/12 起还接管了旧 TrueNAS 的 192.168.6.110；
  - node23：全 NVMe，提供 /home；
  - node11：老的 cold2 池（HDD raidz2），192.168.6.111；
  - 旧 TrueNAS SCALE：5 月退役。
- 日志里的主机名是 `villa-Super-Server-NN`，正文里简称 nodeNN。node32、node34 的 journald 用 UTC，其余是 UTC+8。
- 用户名、作业名换成了 `<user>` 这样的占位符，其余照原样。标了“摘自当时的记录”的，是当时从终端或控制台手抄进文档的，可能省略了字段，省略的地方用 `...` 标出。

## 两种“卡住” {#two-kinds}

NFS 上的“卡住”有两种，处理方式完全不同。

1. 自愈的停顿。客户端会打 `nfs: server X not responding, still trying`，过一阵再打 `OK`（[B1](./client#b1)）。原因在服务端，通常是 I/O 饱和。等着就行，要查就去[服务端](./server)。
2. 永久挂死。进程处于 D 态，kill -9 无效，而且没有 not responding：传输层看起来一切正常，RPC 卡在客户端内部，不会自己好（[B2](./client#b2)、[B3](./client#b3)）。

判断方法：有 not responding 的是服务端慢，只有 hung task、始终没有 not responding 的，是客户端的会话卡死了。

还有一种情况长得和永久挂死一模一样：GPU 驱动的锁死。进程同样是 D 态，kill -9 同样无效，但和 NFS 无关。看 `/proc/<pid>/stack` 里有没有 nfs、sunrpc 的帧，再下结论。

## 卡死以后怎么重启 {#reboot}

不要用 `systemctl reboot`，它会卡在 NFS 卸载上（[G1](./downstream#g1)）。裸 `sync` 也会卡在 NFS 的 superblock 上。步骤是：

1. root 从本地或 BMC 登录；
2. 只对本地文件系统做 sync：`findmnt -rn -t ext4,xfs,vfat -o TARGET | while read m; do sync -f "$m"; done`；
3. `echo b > /proc/sysrq-trigger`；
4. 连登录都进不去，就用 BMC 断电；
5. 如果是 Slurm 节点，起来以后执行 `scontrol update nodename=<node> state=resume`。

有一个例外：如果确认是 [B4](./client#b4) 的 SEQ_MISORDERED 活锁，不用重启，在服务端执行 `echo expire > /proc/fs/nfsd/clients/<id>/ctl`，客户端几秒内就会恢复。

## 看日志之前 {#before}

- `journalctl -k` 隐含 `-b`，只看当前这次开机。跨开机检索要用 `journalctl _TRANSPORT=kernel`。我们第一次复查时就是因为这个，只拿到 207 条记录，改用后是 771 条。
- hung task 每次开机最多报 10 条（`kernel.hung_task_warnings`），之后就不报了。挂死持续几个小时后，后来的受害者在日志里看不到。
- 可以被 kill 的等待不会触发 hung task，NFS 里很多等待是这种，见 [C5](./hung-task#c5)。
- 挂载命令里写的 `proto=` 不一定是实际在用的传输。NFSv4.1 按 client ID 和 server owner 判断是不是同一台服务器，不看传输协议，会把后来的挂载并到已有的 nfs_client 上。已经有 RDMA 挂载时，后挂的 TCP 挂载会静默复用 RDMA，日志里没有任何提示。实际的传输要看 `/proc/self/mountstats` 里的 `xprt:` 行。
- `dmesg -T` 的时间是用开机时刻推算的，和 journald 能差几秒到十几秒。跨机器对时间要用 journald。我们曾经因为这个，以为服务端比客户端早报了 89 秒，实际两边是同一秒。
- 日志洪水会把别的证据挤掉。[B6](./client#b6) 那种每秒一行的重试，能让 journald 把同期的 hung task 记录轮转掉。

## 索引

| 编号 | 关键字 | 性质 |
|---|---|---|
| [A1](./rdma#a1) | `QP N error: local protection error (0x3a 0x0 0x93)` | 永久挂死的入口 |
| [A2](./rdma#a2) | `dump_cqe ... WC error: 10, Message: remote access error` | 服务端侧的影子，单条无害 |
| [A3](./rdma#a3) | LPE 和 REM_ACCESS 同一秒配对 | 永久挂死的入口 |
| [A4](./rdma#a4) | `dump_cqe ... WC error: 4, Message: local protection error` | 同 A1 |
| [A5](./rdma#a5) | `QP N error: success (0x0 0x0 0x0)` | 良性，A1 的伴随物 |
| [A6](./rdma#a6) | `FWTracer: Events were lost` | 良性，A1 的伴随物 |
| [A7](./rdma#a7) | `svcrdma_wc_send_err ... RNR_RETRY_EXC_ERR (13/0x87)` | 永久挂死的入口 |
| [A8](./rdma#a8) | `xprt_rdma_connect_worker [rpcrdma] hogged CPU` | 良性，重连风暴的指示 |
| [A9](./rdma#a9) | `rpcrdma: disagrees about version of symbol` | 安装问题 |
| [B1](./client#b1) | `nfs: server X not responding, still trying` / `OK` | 自愈的停顿 |
| [B2](./client#b2) | `a:rpc_prepare_task [sunrpc] q:ForeChannel Slot table` | 永久挂死的签名 |
| [B3](./client#b3) | `a:call_start [sunrpc] q:delayq` | 永久挂死的签名 |
| [B4](./client#b4) | `nfs4_sequence_done: error=-10063 (SEQ_MISORDERED)` | 永久挂死（活锁） |
| [B5](./client#b5) | `nfs4_schedule_state_manager: kthread_run: -4` | 永久挂死的前兆 |
| [B6](./client#b6) | `check lease failed on NFSv4 server X with error 13` | 自愈，或者无限重试 |
| [B7](./client#b7) | `SUNRPC: reached max allowed number (1) did not add transport` | 良性 |
| [B8](./client#b8) | `nfs4_handle_delegation_recall_error: unhandled error -512.` | 前兆 |
| [B9](./client#b9) | `Callback slot table overflowed` | 自愈的扰动 |
| [B10](./client#b10) | `RPC: Could not send backchannel reply error: -5` | 自愈的扰动 |
| [B11](./client#b11) | `refcount_warn_saturate` ← `nfs_start_delegation_return_locked` | 内核 bug |
| [B12](./client#b12) | `NFS: 192.168.6.110: lost 1 locks` | 服务端问题的后果 |
| [C1](./hung-task#c1) | `folio_wait_bit_common` ← `filemap_fault` | 永久挂死的签名 |
| [C2](./hung-task#c2) | `nfs_wb_all` ← `do_unlk` / `do_setlk` | 永久挂死的签名，通常是第一个 |
| [C3](./hung-task#c3) | `nfs_wb_all` ← `nfs4_file_flush` | 永久挂死的签名 |
| [C4](./hung-task#c4) | `folio_wait_writeback` ← `nfs_write_begin` | 看上下文 |
| [C5](./hung-task#c5) | `rpc_wait_bit_killable` ← `nfs4_proc_getattr` | 挂死的一种表现 |
| [C6](./hung-task#c6) | `nfs4_wait_clnt_recover` ← `nfs4_do_open` | 永久挂死的签名 |
| [C7](./hung-task#c7) | `d_alloc_parallel` / `__nfs_lookup_revalidate` | 连带受害者 |
| [C8](./hung-task#c8) | `rwsem_down_write_slowpath` ← `do_unlinkat` | 连带受害者 |
| [C9](./hung-task#c9) | `__folio_lock` ← `invalidate_inode_pages2_range` | 永久挂死的签名 |
| [C10](./hung-task#c10) | `nfs_lock_and_join_requests` | 自愈的停顿 |
| [D1](./server#d1) | nfsd D 在 `zio_wait` ← `nfsd_splice_read` | 服务端问题 |
| [D2](./server#d2) | `zed: ... class=deadman` | 服务端问题 |
| [D3](./server#d3) | `INFO: task txg_sync:N blocked` | 服务端问题，通常自愈 |
| [D4](./server#d4) | `rpc-srv/tcp: nfsd: ... shutting down socket` | 自愈的扰动 |
| [D5](./server#d5) | `INFO: task nfsd:N blocked` 在 `zil_commit_impl` | 服务端问题，自愈 |
| [D6](./server#d6) | `nfsd invoked oom-killer` | 服务端问题 |
| [D7](./server#d7) | `reconnect_path` → `zfs_get_name` 空转 | 自愈的停顿 |
| [D8](./server#d8) | `mm_vmscan_wakeup_kswapd` order=10，ARC 贴在 c_min | 服务端慢性问题 |
| [D9](./server#d9) | `BUG nfsd_file: Objects remaining on __kmem_cache_shutdown()` | 良性（关机时） |
| [D10](./server#d10) | `/proc/fs/nfsd/clients/*/info` | 诊断信息 |
| [E1](./disk#e1) | `critical medium error` / `Sense Key : Medium Error` | 硬件 |
| [E2](./disk#e2) | `FAILED Result: hostbyte=DID_SOFT_ERROR ... cmd_age=48s` | 硬件，慢 I/O 触发 RDMA 报错 |
| [E3](./disk#e3) | `zpool status` FAULTED、`ereport.fs.zfs.delay` | 硬件 |
| [E4](./disk#e4) | smartd `Currently unreadable (pending) sectors` | 硬件前兆 |
| [F1](./iommu#f1) | `AMD-Vi: Completion-Wait loop timed out` | 独立的平台问题 |
| [G1](./downstream#g1) | 关机卡在 NFS 卸载 | 挂死的后果 |
| [G2](./downstream#g2) | slurm `Kill task failed` | 挂死的后果 |
| [G3](./downstream#g3) | 启动和模块加载的良性噪声 | 良性 |
