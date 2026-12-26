---
title: NFS 日志图鉴 - 客户端 RPC 与会话
layout: wiki
wiki: docs-nfs-logs
order: 1003
---

这一页是 NFS 客户端 sunrpc 和 NFSv4 状态机打出的日志，TCP 和 RDMA 都适用。B2、B3 不是内核主动打印的，内容来自 debugfs，见各条说明。环境和缩写见[总览](./overview)。

## B1 `nfs: server X not responding, still trying` / `timed out` / `OK` {#b1}

```text
2026-06-01T16:32:44+08:00 villa-Super-Server-33 kernel: nfs: server 192.168.6.110 not responding, still trying
2026-06-01T16:33:19+08:00 villa-Super-Server-33 kernel: nfs: server 192.168.6.110 not responding, timed out
2026-06-01T16:36:19+08:00 villa-Super-Server-33 kernel: rpc_check_timeout: 20 callbacks suppressed
2026-06-01T16:39:54+08:00 villa-Super-Server-33 kernel: nfs: server 192.168.6.110 OK
```

一个 RPC 在一个大超时周期里没收到回复，就会打这一行。周期长短由挂载参数 timeo 和 retrans 决定，我们的 TCP 挂载是几分钟。

- `still trying`：hard 挂载上的普通请求，会一直重试。
- `timed out`：在 hard 挂载上，来自那些本来就允许超时放弃的后台 RPC，比如续租、状态恢复、委派归还（内核里带 `RPC_TASK_TIMEOUT` 标志的那些），不代表应用的 read、write 返回了错误。
- `OK`：之后第一个回复到了。多台客户端同一秒打 OK，说明是服务端那边的事件。
- `rpc_check_timeout: N callbacks suppressed`：这类消息被限流掉的条数。

这是自愈的停顿。我们所有 not responding 到 OK 的窗口，原因都在服务端：I/O 饱和（月度 scrub，或者随机小读把 raidz2 打满），或者服务端重启、IP 被别的机器接管。7 月以后它全部指向 node36，全部等到了 OK。看到它就去服务端看 `/proc/pressure/io` 和 nfsd 的栈（[D1](./server#d1)）。

反过来，我们所有的永久挂死都没有 not responding：传输层一切正常，RPC 卡在客户端内部。只有 hung task、始终没有 not responding 的，去查 [B2](#b2)、[B3](#b3)。

## B2 `a:rpc_prepare_task [sunrpc] q:ForeChannel Slot table` {#b2}

```text
2026-06-12T18:29:20+08:00 villa-Super-Server-33 kernel: 57548 c084      0 c277f80b        0        0 cd6be083 nfsv4 GETATTR a:rpc_prepare_task [sunrpc] q:ForeChannel Slot table
2026-06-12T18:29:20+08:00 villa-Super-Server-33 kernel: 32185 c005      0 4fad1ab7        0        0 ed75fa77 nfsv4 COMMIT a:rpc_prepare_task [sunrpc] q:ForeChannel Slot table
2026-06-12T18:29:20+08:00 villa-Super-Server-33 kernel: 32276 5085      0 4fad1ab7        0        0 b6a5e0f1 nfsv4 DELEGRETURN a:rpc_prepare_task [sunrpc] q:ForeChannel Slot table
2026-06-12T18:29:20+08:00 villa-Super-Server-33 kernel:  1035 5285      0 897f8f67        0        0  f8be518 nfsv4 SEQUENCE a:rpc_prepare_task [sunrpc] q:ForeChannel Slot table
```

这些行内核不会主动打印。内容来自 `/sys/kernel/debug/sunrpc/rpc_clnt/<n>/tasks`，当时我们把它写进了 kmsg，所以带着 `kernel:` 前缀。客户端是 node33（6.12.85），RDMA 和纯 TCP 上都见过：6/12 node33 走 RDMA，181 个任务里有 130 个卡在这里。6/17 node35 走纯 TCP。

每行是一个 rpc_task，最要紧的是最后两段：`a:` 是下一步要执行的状态机函数，`q:` 是它睡在哪个等待队列上。`a:rpc_prepare_task q:ForeChannel Slot table` 表示这个任务还没拿到会话 slot，排在 fore channel 的 slot 表上。

连 SEQUENCE 这种恢复流程自己发的探针都排在这里，说明 slot 表处于 draining 状态，在等一次永远结束不了的会话恢复，已经死锁了。这时 `/sys/kernel/debug/sunrpc/rpc_xprt/*/info` 显示 `state: 0x12`（CONNECTED|BOUND），服务端那边这个客户端的租约也还活着。

这是永久挂死的签名，不会自愈，只能重启，方法见[总览](./overview#reboot)。

## B3 `a:call_start [sunrpc] q:delayq` {#b3}

```text
2026-06-12T18:29:20+08:00 villa-Super-Server-33 kernel: 32064 c005      0 4fad1ab7        0     2524 29a5c838 nfsv4 WRITE a:call_start [sunrpc] q:delayq
2026-06-12T18:29:20+08:00 villa-Super-Server-33 kernel: 32005 c085      0 4fad1ab7        0     2524 2e1becc9 nfsv4 OPEN_NOATTR a:call_start [sunrpc] q:delayq
```

来源同 [B2](#b2)。任务被 `rpc_delay` 挂在 delayq 上，定时器到点后回到 `call_start` 重发。我们见过的几次：

- 6/12 node33，RDMA，51 个任务；
- 6/22 node32，Ubuntu 6.8，TCP，5 个 WRITE；
- 6/28 node35，6.12.85，TCP，2 个 WRITE。

两种不同的死法在这里长得一模一样：

1. 定时器不再触发。6/12 那 51 个任务的 8 秒退避，过了 90 分钟也没醒，这是 xprtrdma 丢了唤醒。6/22 node32 的 5 个 WRITE 一直没发出去，进程的 `write_bytes` 30 分钟不变。
2. 定时器准点触发，请求真的发了出去，服务端真的回了错，任务又被挂回来。这就是 6/28 的 SEQ_MISORDERED 活锁，见 [B4](#b4)。

区分方法是隔几秒采两次。第 6 列是剩余超时（jiffies），如果它倒数到底后又重置，而且 mountstats 里这个操作的 errors 在涨，就是活锁，可以用 B4 的 expire 救回来。数值冻住不动，就是丢了唤醒，只能重启。

## B4 `nfs4_sequence_done: error=-10063 (SEQ_MISORDERED)` {#b4}

```text
# node35 tracepoint（nfs4_sequence_done、rpc_task_end、xprt_transmit、rpc_stats_latency），2026-06-28
# 手抄自当时的记录，... 是记录时省略的字段
xprt_transmit:     task:0000bf3a@1 xid=... seqno=0 status=0
rpc_task_end:      task:0000bf3b@1 ... runstate=RUNNING|ACTIVE status=-10063 action=rpc_exit_task
rpc_stats_latency: task:0000bf3b@1 nfsv4 WRITE backlog=15103041 rtt=1152 execute=15104212
nfs4_sequence_done: error=-10063 (SEQ_MISORDERED) session=0x39186e25 slot_nr=10 seq_nr=1 highest_slotid=0 target_highest_slotid=0
nfs4_sequence_done: error=-10063 (SEQ_MISORDERED) session=0x39186e25 slot_nr=11 seq_nr=1 highest_slotid=0 target_highest_slotid=0
```

客户端 node35（Debian 13，6.12.85），纯 TCP，nconnect=4，服务端是 node36（PVE 9，7.0.2）。当时是一个普通的扩散模型训练在写 checkpoint，没有 agent，没有委派，也没有 RDMA。dmesg 里只留下一串 [C3](./hung-task#c3) 那样的 hung task，这几行是事后打开 tracepoint 才看到的。

服务端说 slot 10、11 的 seqid 乱序（NFS4ERR_SEQ_MISORDERED 就是 10063）。6.12 客户端在 `nfs41_sequence_process` 里只做一件事：把 seq_nr 设回已发送过的最大值，`rpc_delay` 15 秒，再重发。它有一条发 solo SEQUENCE 自愈的分支，条件是 seq_nr 比 last_acked 大 1 以上。新启用的 slot 是 seq_nr=1、last_acked=0，差值正好是 1，进不了这个分支。这条代码路径上也到不了会话恢复。于是每 15 秒一轮，永远停不下来。`backlog=15103041`（微秒）就是那 15 秒。

源头在服务端：

1. 6.14 起，nfsd 在内存回收时会缩小会话的 slot 数，通告给客户端的 target 变小（这里是 `target_highest_slotid=0`）；
2. 客户端随即释放高位 slot；
3. 之后突发写入，客户端重新启用这些 slot，seq_nr 从 1 开始；
4. 服务端那一侧没有把它们当新 slot 处理，于是回了 SEQ_MISORDERED。

这是永久挂死（活锁）。不用重启就能救：在服务端执行 `echo expire > /proc/fs/nfsd/clients/<id>/ctl`，客户端几秒内会重建会话。根治是让服务端不再缩减 slot，我们给 nfsd 打了补丁，让 `reduce_session_slots()` 直接返回，经过见[这篇文章](../../_posts/tech/2026-12-1-NFS-Saga.md#补丁)。服务端看到的样子见 [D10](./server#d10)。

## B5 `nfs4_schedule_state_manager: kthread_run: -4` {#b5}

```text
2026-06-19T12:57:55+08:00 villa-Super-Server-33 kernel: nfs4_schedule_state_manager: kthread_run: -4
2026-06-21T10:30:13+08:00 villa-Super-Server-33 kernel: nfs4_schedule_state_manager: kthread_run: -4
2026-06-22T16:50:38+08:00 villa-Super-Server-33 kernel: nfs4_schedule_state_manager: kthread_run: -4
2026-06-22T22:33:56+08:00 villa-Super-Server-33 kernel: nfs4_schedule_state_manager: kthread_run: -4
2026-06-22T23:01:41+08:00 villa-Super-Server-33 kernel: nfs4_schedule_state_manager: kthread_run: -4
```

客户端要做 NFSv4 状态恢复时，会在当前进程的上下文里调用 `kthread_run` 创建状态管理线程。如果这个进程恰好收到了 SIGKILL，`kthread_create` 里的 `wait_for_completion_killable` 会被打断，返回 -EINTR（-4），恢复线程就没创建出来。这一轮恢复就此作废，等着恢复的请求只能等下一次别的事件再触发。

我们只在 node33（Debian 13，6.12.85，/home 已经走 TCP）上见过，一共 7 次。其中 6/19 到 6/22 有 5 次，6/23 11:37 /home 整体挂死。

这是永久挂死的前兆。出现一次就说明这台机器上有进程在 NFS 状态恢复途中被 SIGKILL。我们见到它的那段时间，SIGKILL 主要来自 agent harness 超时清理子进程，OOM killer 也会造成同样的结果。

## B6 `NFS: state manager: check lease failed on NFSv4 server X with error 13` {#b6}

```text
2026-05-12T21:04:15+0800 villa-Super-Server-17 kernel: NFS: state manager: check lease failed on NFSv4 server 192.168.6.110 with error 13
2026-06-20T06:19:55+0800 villa-Super-Server-13 kernel: NFS: state manager: check lease failed on NFSv4 server 192.168.6.111 with error 13
2026-06-20T06:19:56+0800 villa-Super-Server-13 kernel: NFS: state manager: check lease failed on NFSv4 server 192.168.6.111 with error 13
```

状态管理器检查租约时拿到 error 13，也就是 EACCES：服务端拒绝了这个客户端的请求。可能是 RPC 层的认证被拒，也可能是 NFS 层回了 NFS4ERR_ACCESS，这一行分不出来。状态管理器失败后睡 1 秒再试，没有次数上限，所以约每秒一行。

我们见过两种情形：

1. 5/12 21:04，旧 TrueNAS 的 IP（.110）切到 node36，nfsd 刚启动。几台客户端各打了约 20 条，20 秒内恢复。
2. node13、node22、node25、node28 对已经不再提供服务的 node11（.111）连着刷了几天到几周。node13 一台机器 9 天刷了 69 万行 journald，kern.log 另有 220 万行。

第一种会自愈。第二种是无限重试，日志洪水会把 journald 里同期的其他证据挤掉，node13、node22 的 hung task 记录就是这样丢的。

服务端刚启动的，等导出加载完就好。服务端是故意下线的，就在客户端 `umount -f -l` 掉这个挂载，再清掉 fstab 和 automount。撤掉一台 NFS 服务端之前，最好先把客户端卸干净。

## B7 `SUNRPC: reached max allowed number (1) did not add transport to server` {#b7}

```text
2026-06-08T19:54:16+08:00 villa-Super-Server-33 kernel: SUNRPC: reached max allowed number (1) did not add transport to server: 192.168.6.110
```

NFSv4.1 发现两个地址属于同一台服务器（session trunking），想把新地址加成一条额外的传输，但 `max_connect` 默认是 1，于是不加。打出来的是原有那条传输的地址。

我们这里 node36 同时持有旧 cold1 的 .110 和自己的 .136，后挂上的 .136 挂载被并进了 .110 的会话，node32 到 node36 的流量因此一直走旧 IP。这是良性噪声。如果不想让两个地址合并，就别让同一台服务器在同一网段对同一批客户端暴露两个 IP。

## B8 `NFS: nfs4_handle_delegation_recall_error: unhandled error -512.` {#b8}

```text
2026-05-19T09:32:43+08:00 villa-Super-Server-33 kernel: NFS: nfs4_handle_delegation_recall_error: unhandled error -512.
```

node33（6.12.85）的 /home 经 RDMA 挂在 node23（6.17）上，当时服务端还开着写委派。服务端召回委派时，客户端要把委派覆盖的 open、lock 换成真正的服务端状态，这个 RPC 被信号打断了（-512 是 ERESTARTSYS）。这个函数的 switch 里没有对应分支，打一行日志就把错误返回上去。

它和 [B5](#b5) 同源，都是进程在 NFS 状态切换的中途被杀，本身不会让挂载挂死。服务端内核 6.6 起默认发写委派，用不上可以 `sysctl fs.leases-enable=0` 关掉。我们关掉以后，挂死照样发生。

## B9 `Callback slot table overflowed` {#b9}

```text
2026-05-18T07:10:12+0000 villa-super-server-34 kernel: Callback slot table overflowed
2026-05-18T07:10:12+0000 villa-super-server-34 kernel: Callback slot table overflowed
```

Linux 客户端的 backchannel 只有 1 个回调 slot（`NFS41_BC_MAX_CALLBACKS` 是 1）。服务端在上一个回调（比如 CB_RECALL）还没结束时又发来一个，客户端找不到空闲的 backchannel 请求，打这一行，然后关掉这条 TCP 连接，等服务端重连后重发。

我们在 node34（Ubuntu 6.8）走 TCP 挂 node36（7.0.2）时见过，当时服务端开着写委派。它会自愈，但会在流量进行中拆一次连接。关掉委派能大幅减少回调，见 [B8](#b8)。

## B10 `RPC: Could not send backchannel reply error: -5` {#b10}

```text
2026-04-24T22:15:32+08:00 villa-Super-Server-33 kernel: RPC: Could not send backchannel reply error: -5
```

客户端处理完一个服务端回调，回复没发出去（-5 是 EIO，那一刻传输是坏的），只能丢掉，等服务端重连后重发。服务端那边，回调一直失败就会把这个客户端的 callback 标成 DOWN，并在 SEQUENCE 回复里带上 `SEQ4_STATUS_CB_PATH_DOWN`，客户端看到后会重新绑定连接（BIND_CONN_TO_SESSION）。

我们在 node33（6.12.74 inbox）走 RDMA 挂 node23 时见过一次，是刷完固件重启后约 1.5 小时。单条可以忽略，成片出现时去服务端看 [D10](./server#d10) 里的 callback state。

## B11 `refcount_warn_saturate` ← `nfs_start_delegation_return_locked` {#b11}

```text
# WARNING 头一行没有逐字保留下来，下面是同一秒的栈帧
2026-01-23T23:55:36+0000 villa-super-server-32 kernel:  nfs_start_delegation_return_locked+0xb5/0xc0 [nfsv4]
2026-01-23T23:55:36+0000 villa-super-server-32 kernel:  nfs4_inode_return_delegation+0x20/0xc0 [nfsv4]
2026-01-23T23:55:36+0000 villa-super-server-32 kernel:  nfs4_proc_remove+0x11e/0x130 [nfsv4]
2026-01-23T23:55:36+0000 villa-super-server-32 kernel:  nfs_safe_remove+0x85/0x1f0 [nfs]
2026-01-23T23:55:36+0000 villa-super-server-32 kernel:  nfs_unlink+0x88/0x1d0 [nfs]
# 同一秒的第二份 WARNING：
2026-01-23T23:55:36+0000 villa-super-server-32 kernel:  nfs_put_delegation+0x7e/0x90 [nfsv4]
2026-01-23T23:55:36+0000 villa-super-server-32 kernel:  nfs_end_delegation_return+0xc9/0x170 [nfsv4]
2026-01-23T23:55:36+0000 villa-super-server-32 kernel:  nfs4_inode_return_delegation+0x8e/0xc0 [nfsv4]
```

WARNING 头一行的位置是 `lib/refcount.c` 里的 `refcount_warn_saturate`。unlink 之前要先归还这个文件的委派，归还路径上委派对象的引用计数出了错，同一秒在 start 和 end 两处各报一次。这是客户端委派代码的 bug，我们在 node32（Ubuntu 6.8，DOCA DKMS）上只见过这一次，没有后续影响。

## B12 `NFS: 192.168.6.110: lost 1 locks` {#b12}

```text
2026-03-13T10:50:51+0000 villa-super-server-32 kernel: NFS: 192.168.6.110: lost 1 locks
```

状态恢复之后，有 1 把 POSIX 锁没能重新拿回来。应用以为自己还拿着这把锁，实际已经丢了。客户端会给这把锁标上 lost，之后用它做的 I/O 返回 EIO。nfs 模块参数 `recover_lost_locks` 默认是关的，不会再去抢回来。

我们在 node32（Ubuntu 6.8）走 TCP 挂旧 TrueNAS（.110）时见过，当时 TrueNAS 整个池停滞（[D2](./server#d2)）。这是服务端问题的后果，有数据一致性风险。看到它，就去查当时是什么程序持着锁（SQLite、git 的 index.lock 之类），检查它的数据。
