---
title: NFS 日志图鉴 - hung task 和 D 态栈
layout: wiki
wiki: docs-nfs-logs
order: 1004
---

这一页是挂死时受害进程的栈。栈本身只能说明某个 RPC 回不来，说明不了原因，原因要看 [B2](./client#b2)、[B3](./client#b3) 里 rpc tasks 的状态。

hung task 第一次报是 122 秒（`hung_task_timeout_secs=120` 加上扫描间隔），之后按 120 秒递增，每次开机最多报 10 条。我们的原始日志只留下了 journald 里 nfs、sunrpc 模块的帧。其余帧写在正文里，没有放进代码块。

## C1 `folio_wait_bit_common` ← `filemap_fault`（mmap 缺页） {#c1}

```text
# /proc/<pid>/stack，node33，2026-04-25，摘自当时的记录
[<0>] folio_wait_bit_common+0x132/0x320
[<0>] filemap_fault+0x37b/0xd40
[<0>] __do_fault+0x30/0x170
[<0>] do_user_addr_fault+0x217/0x620
[<0>] exc_page_fault+0x7e/0x180
```

客户端在 RDMA 挂载上用 mmap 读大文件（safetensors），4 月在 node33 上出现过多次。

缺页要等一个 folio 的 PG_locked 清掉，而把它读进来的那个 READ，在 QP 出错时丢了回复，于是这个 folio 永远不会解锁。卡住的是特定文件的特定偏移：buffered 读到这一段就跟着卡，`dd iflag=direct` 读同一段却立刻返回。换进程、重新提交作业，读到这一段照样卡。所谓“总挂在同一个文件上”就是这个原因，文件本身没有问题。此时 xprt 显示 `state: 0x12`，rpcrdma 也显示连接正常。

这是永久挂死的签名，只能重启。`systemctl reboot` 会卡在卸载上，要准备 sysrq-b 或者 BMC 断电，见[总览](./overview#reboot)。

## C2 `nfs_wb_all` ← `do_unlk` / `do_setlk`（fcntl 锁） {#c2}

```text
2026-04-24T16:55:50+08:00 villa-Super-Server-33 kernel:  nfs_wb_all+0x25/0x120 [nfs]
2026-04-24T16:55:50+08:00 villa-Super-Server-33 kernel:  do_unlk+0x2f/0xe0 [nfs]
2026-04-24T16:55:50+08:00 villa-Super-Server-33 kernel:  nfs_wb_all+0x25/0x120 [nfs]
2026-04-24T16:55:50+08:00 villa-Super-Server-33 kernel:  do_setlk+0x26/0xe0 [nfs]
```

hung task 的头一行是 `INFO: task sqlx-sqlite-wor:<pid> blocked for more than 122 seconds.`，完整的帧序列是 `folio_wait_bit_common` → `folio_wait_writeback` → `__filemap_fdatawait_range` → `filemap_write_and_wait_range` → `nfs_wb_all` → `do_unlk` → `fcntl_setlk` → `do_fcntl` → `__x64_sys_fcntl`。

NFS 在释放和获取字节范围锁之前，要先把这个文件的脏页全部写回。其中一页的 WRITE 永远完不成，fcntl 就永远不返回。SQLite 每个事务都要加锁、解锁，所以写回一卡住，最先暴露出来的总是它。

`sqlx-sqlite-wor` 是 Codex 的 SQLite 线程，当时它把会话库放在 NFS 上的家目录里。node33 的 4/24、5/28、6/12 三次挂死，第一批受害者都是它。6/23 那次走 TCP，同一个线程卡在 `nfs_wb_all` ← `nfs_setattr`。5/28 还有 fsync 的版本（`nfs_file_fsync` → `file_write_and_wait_range`）。

已经挂了只能重启。我们当时的做法是把 agent 的 SQLite 重定向到 tmpfs。

## C3 `nfs_wb_all` ← `nfs4_file_flush`（close 和进程退出） {#c3}

```text
2026-06-28T21:24:54+08:00 villa-Super-Server-35 kernel:  nfs_wb_all+0x25/0x120 [nfs]
2026-06-28T21:24:54+08:00 villa-Super-Server-35 kernel:  nfs4_file_flush+0x6d/0x90 [nfsv4]
```

完整的帧序列是 `folio_wait_bit_common` → `folio_wait_writeback` → `__filemap_fdatawait_range` → `filemap_write_and_wait_range` → `nfs_wb_all` → `nfs4_file_flush` → `filp_flush` → `__x64_sys_close`。进程退出时的变体是 `filp_close` → `put_files_struct` → `do_exit`（node33 5/29，连 sshd 都卡在这里）。容器 init 的变体是 `zap_pid_ns_processes` → `do_exit`（node32 6/22）。

close() 要把脏页写回，这是 close-to-open 一致性的要求。进程退出时也要逐个 close，所以被杀的进程同样停在这里，成了杀不掉的 D 进程。容器的 PID namespace 拆不掉，slurm 报 Kill task failed（[G2](./downstream#g2)）。

这是最常见的受害者栈。它只说明有 WRITE 回不来，原因要看 rpc tasks：排在 Slot table 上是 [B2](./client#b2)，WRITE 停在 delayq 上是 [B3](./client#b3) 或 [B4](./client#b4)。上面这两行来自 6/28 node35，就是 B4 那一次。

## C4 `folio_wait_writeback` ← `nfs_write_begin`（写到正在回写的页） {#c4}

```text
2026-04-24T16:59:52+08:00 villa-Super-Server-33 kernel:  nfs_write_begin+0x75/0x2c0 [nfs]
2026-04-24T16:59:52+08:00 villa-Super-Server-33 kernel:  nfs_file_write+0x17c/0x250 [nfs]
```

栈顶是 `folio_wait_bit_common` → `folio_wait_writeback` → `__filemap_get_folio` → `nfs_write_begin`。Ubuntu 6.8 上写法不同，是 `folio_wait_bit` → `folio_wait_writeback` → `folio_wait_stable`，或者从 `nfs_pageio_complete` 进来。

进程要改一页，而这一页上一次的 WRITE 还没被确认。要看上下文：前后有 [B1](./client#b1) 的 not responding 和 OK，就是服务端慢，回复到了就好。没有 B1，它就是客户端挂死的一部分。

## C5 `rpc_wait_bit_killable` ← `nfs4_proc_getattr`（stat 卡住） {#c5}

```text
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  rpc_wait_bit_killable+0x11/0x70 [sunrpc]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  __rpc_execute+0x11f/0x480 [sunrpc]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  rpc_execute+0xca/0xf0 [sunrpc]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  rpc_run_task+0x145/0x1b0 [sunrpc]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  nfs4_do_call_sync+0x6d/0xb0 [nfsv4]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  _nfs4_proc_getattr+0x13e/0x170 [nfsv4]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  nfs4_proc_getattr+0x76/0x100 [nfsv4]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  __nfs_revalidate_inode+0xb2/0x2d0 [nfs]
```

这是 node33 4/24 sysrq-w 的输出，journald 里只保留了 nfs、sunrpc 的帧。6/17 node35 走纯 TCP 挂死时，四个训练 rank 全停在 `__do_sys_newstat` → `vfs_statx` → `nfs_getattr` → `__nfs_revalidate_inode` → `nfs4_proc_getattr` → `rpc_wait_bit_killable`。

同步 RPC（这里是 GETATTR）在等回复，或者在等 slot。这种睡眠可以被 kill，khungtaskd 不报，只有 sysrq-w 或者 `/proc/<pid>/stack` 看得到。kill -9 能让进程走掉，但 RPC 和 slot 的问题还在，下一个 stat() 接着卡。slot 表抽干时，所有 stat、ls 都停在这里，用户看到的就是 ls 不返回。处理同 [B2](./client#b2)。

## C6 `nfs4_wait_clnt_recover` ← `nfs4_do_open`（等状态恢复） {#c6}

```text
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  nfs_wait_bit_killable+0x20/0x80 [nfs]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  nfs4_wait_clnt_recover+0x6d/0xb0 [nfsv4]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  nfs4_client_recover_expired_lease+0x1b/0x50 [nfsv4]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  nfs4_do_open+0x173/0xb70 [nfsv4]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  nfs4_atomic_open+0xfa/0x110 [nfsv4]
2026-04-24T17:11:43+08:00 villa-Super-Server-33 kernel:  nfs4_file_open+0x13f/0x230 [nfsv4]
```

open() 发现客户端正在做状态恢复，就先等恢复结束。恢复卡住了，所有新的 open 都排在这里。恢复卡住的原因，要么是状态管理线程在空转，要么是它根本没创建出来（[B5](./client#b5)）。node33 4/24 的 sysrq-w 里有 14 个这样的进程。

6/2 node16（Ubuntu 6.8，RDMA）旁边还有 `rpc_wait_bit_killable` → `nfs4_call_sync_sequence` → `_nfs41_test_stateid`，卡了好几天。那是恢复流程本身在逐个验证 stateid，它的 RPC 同样回不来。这是状态机层面的永久挂死，只能重启。

## C7 `d_alloc_parallel` / `__nfs_lookup_revalidate`（路径查找） {#c7}

```text
2026-04-01T07:50:05+0000 villa-super-server-34 kernel:  ? __pfx_nfs4_do_lookup_revalidate+0x10/0x10 [nfs]
2026-04-01T07:50:05+0000 villa-super-server-34 kernel:  __nfs_lookup_revalidate+0x113/0x160 [nfs]
2026-04-01T07:50:05+0000 villa-super-server-34 kernel:  nfs4_lookup_revalidate+0x15/0x30 [nfs]
```

另一种写法是 `INFO: task rg:<pid> blocked`，栈是 `d_alloc_parallel` → `__lookup_slow` → `walk_component` → `path_lookupat`（node33 6/23）。上面三行是 node34 上的 git。

同一个目录项同一时刻只允许一个 LOOKUP 在途，后来的进程在 `d_alloc_parallel` 等前一个。revalidate 的版本是在等目录项重新校验的回复。这些都是排在后面的连带受害者，真正卡住的是前面那一个在途的 RPC。

## C8 `rwsem_down_write_slowpath` ← `do_unlinkat` / `filename_create`（目录锁） {#c8}

这一条没有留下 journald 原文，只有 hung task 的帧序列：

- login-1 6/13 的 libuv-worker（多半是 VS Code server）：`rwsem_down_write_slowpath` → `down_write` → `do_unlinkat` → `__x64_sys_unlink`；
- service-vm-2 6/24 的 mkdir：`rwsem_down_write_slowpath` → `down_write` → `filename_create` → `do_mkdirat`；
- node32 4/29 的 rm：同 unlink 的版本，报了 9 条；
- 读锁的版本：`rwsem_down_read_slowpath` ← `nfs_do_access`。

目录的 i_rwsem 被另一个卡在 NFS RPC 里的任务拿着，比如这个目录里的一次 unlink 或 create 正在等回复。之后所有要在这个目录里增删文件的进程，都排在这把锁上。这些也是连带受害者。

## C9 `__folio_lock` ← `invalidate_inode_pages2_range`（页缓存作废） {#c9}

```text
2026-03-31T02:10:00+0000 villa-super-server-34 kernel:  nfs_invalidate_mapping+0xb3/0x160 [nfs]
2026-03-31T02:10:00+0000 villa-super-server-34 kernel:  nfs_clear_invalid_mapping+0xcf/0x1d0 [nfs]
2026-03-31T02:10:00+0000 villa-super-server-34 kernel:  nfs_revalidate_mapping+0x57/0x80 [nfs]
2026-03-31T02:10:00+0000 villa-super-server-34 kernel:  nfs_file_read+0x6d/0x100 [nfs]
```

栈顶是 `INFO: task cat:<pid> blocked`，然后是 `folio_wait_bit_common` → `__folio_lock` → `invalidate_inode_pages2_range` → `invalidate_inode_pages2`。node34（Ubuntu 6.8，RDMA）3/31 的 cat 从 122 秒一直报到 1228 秒。node33 4/27 也有一次 cat，在 6.12 上 `invalidate_inode_pages2_range` 直接接 `nfs_clear_invalid_mapping`。

read() 发现文件属性变了，要先作废页缓存，而作废要逐页加锁，其中一页被一个回不来的 READ 锁着。和 [C1](#c1) 是同一个原因，只是入口换成了 read()。这是永久挂死的签名。

## C10 `nfs_lock_and_join_requests` {#c10}

这一条没有留下原文，只有帧序列：`nfs_file_write` → `nfs_write_end` → `nfs_update_folio` → `nfs_lock_and_join_requests`。

9/13 node17（Ubuntu 6.8）走 TCP 挂 node36，同时 8 台客户端报 .136 not responding。要写的这一页上还挂着一个没收到回复的 WRITE 请求，新的写入要先和它合并，只能等着。服务端 I/O 饱和时，WRITE 的回复分别迟到了 5 分 20 秒和 7 分 30 秒，之后自己恢复了。用户看到的“某个文件卡住了”，就是作业正在写的那个文件。

这是自愈的停顿，服务端那边的情况见 [D1](./server#d1)。
