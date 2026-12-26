---
title: NFS 日志图鉴 - RDMA 传输层
layout: wiki
wiki: docs-nfs-logs
order: 1002
---

这一页是 NFS over RDMA（RoCEv2，ConnectX-5）上见过的报错。网卡是 HPE CX555A，客户端驱动先后用过 DOCA DKMS 和 inbox，固件先后是 16.35.4030 和 16.35.8002。环境和缩写见[总览](./overview)。

## A1 `QP N error: local protection error (0x3a 0x0 0x93)` {#a1}

```text
2026-06-09T20:07:51+08:00 villa-Super-Server-33 kernel: mlx5_0/1: QP 148 error: local protection error (0x3a 0x0 0x93)
2026-04-24T16:52:42+08:00 villa-Super-Server-33 kernel: mlx5_0/1: QP 134 error: local protection error (0x3a 0x0 0x93)
2026-04-25T13:11:42+08:00 villa-Super-Server-33 kernel: mlx5_0/1: QP 148 error: local protection error (0x3a 0x0 0x97)
2025-12-30T08:54:30+0000 villa-super-server-34 kernel: mlx5_0/1: QP 138 error: local protection error (0x3e 0x0 0xaa)
```

这一行出现在客户端。服务端用 RDMA WRITE 把 READ、READDIR 的回复写进客户端注册的内存，但目标 rkey 已经被客户端自己作废了。作废是因为这个 RPC 先被放弃了：要么进程被 kill，要么 xprtrdma 等了 60 秒超时、断开重连。`frwr_unmap` 发出 LOCAL_INV，回复晚到了一步。括号里的三个数是 vendor syndrome，NVIDIA 没有公开它们的含义。

单看一条，只是一个已经放弃的 RPC 的回复落了空。但这条 QP 随即进入错误状态，整条连接被拆掉。拆连接时如果还有别的请求在途，客户端可能丢失唤醒，进入 [B2](./client#b2)、[B3](./client#b3) 那样的永久挂死。4 月的某 4 天里它出现了 15 次，其中 1 次走到了永久挂死。

它通常 3 到 8 条同一秒成串出现，nconnect 的几条 QP 一起出错。换驱动、刷固件、加 `iommu=pt` 之后都照样出现。看到它，就去服务端同一秒找 [A2](#a2) 配对，再看客户端 `/sys/kernel/debug/sunrpc/rpc_clnt/*/tasks` 有没有积压。我们最后把元数据密集的挂载都改走了 TCP。

## A2 `dump_cqe ... WC error: 10, Message: remote access error` {#a2}

```text
2026-06-09T20:07:51+08:00 villa-Super-Server-23 kernel: infiniband mlx5_0: dump_cqe:276:(pid 627): WC error: 10, Message: remote access error
2026-06-09T20:07:51+08:00 villa-Super-Server-23 kernel: cqe_dump: 00000000: 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
2026-06-09T20:07:51+08:00 villa-Super-Server-23 kernel: cqe_dump: 00000010: 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
2026-06-09T20:07:51+08:00 villa-Super-Server-23 kernel: cqe_dump: 00000020: 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
2026-06-09T20:07:51+08:00 villa-Super-Server-23 kernel: cqe_dump: 00000030: 00 00 00 00 00 00 88 13 08 00 b2 bf 6c 68 1c d2
```

这一行出现在服务端，也就是发起 RDMA WRITE 的一方：往客户端写数据时被对端拒绝，原因是 rkey 无效。我们在 PVE 9（6.17）的 node11 和 node23 上见过。

最后一行是 `struct mlx5_err_cqe` 的末 16 字节，各字节的含义如下：

- 偏移 0x36 的 `88` 是 vendor syndrome；
- 0x37 的 `13` 是 syndrome REMOTE_ACCESS_ERR；
- 0x38 的 `08` 是出错 WQE 的 opcode，即 RDMA_WRITE；
- 后面 3 字节 `00 b2 bf` 是 QPN；
- 再后面 2 字节 `6c 68` 是 wqe_counter；
- 最后是 signature 和 op_own。op_own 在 `d2`、`d3` 之间变化，只是 CQ 环的 owner 位。

开头的 `(pid N)` 只是恰好在轮询 CQ 的那个线程，没有意义。

我们这里 626 次全部是 `88 13 08`，也就是全部出在把 READ 回复写进客户端这一步。挂死时卡在 `nfs_wb_all` 的写回请求，是同一条 QP 上的连带受害者。

它只拆这一条连接，服务端自己没事，是客户端 [A1](#a1) 在另一端的影子。按秒对齐客户端的 A1，或者用 QPN 在 `rdma res show qp` 里找对端。node11 的次数是 node23 的两倍，多出来的那些来自坏盘拖慢的 I/O（[E2](./disk#e2)），错误本身完全一样。`dump_cqe` 是内联函数，kprobe 挂不上。

## A3 LPE 和 REM_ACCESS 同一秒出现：一次被录下来的 kill {#a3}

```text
# 客户端 node33
2026-06-09T20:07:51+08:00 villa-Super-Server-33 kernel: mlx5_0/1: QP 148 error: local protection error (0x3a 0x0 0x93)
# 服务端 node23
2026-06-09T20:07:51+08:00 villa-Super-Server-23 kernel: infiniband mlx5_0: dump_cqe:276:(pid 627): WC error: 10, Message: remote access error
2026-06-09T20:07:51+08:00 villa-Super-Server-23 kernel: cqe_dump: 00000030: 00 00 00 00 00 00 88 13 08 00 b2 bf 6c 68 1c d2
# 另一对：node16（Ubuntu 6.8）和 node23
2026-06-24T21:02:42+0800 villa-Super-Server-16 kernel: mlx5_0/1: QP 11768 error: local protection error (0x3a 0x0 0x93)
2026-06-24T21:02:42+08:00 villa-Super-Server-23 kernel: cqe_dump: 00000030: 00 00 00 00 00 00 88 13 08 00 70 5b 3b 89 fc d2
```

6/9 20:07:51，node33（6.12.85）的 /home 经 RDMA 挂在 node23（6.17）上。事发前我们在两端打开了 `mlx5:mlx5_fw` tracepoint，固件把 QP 上下文和整个 WQE、CQE 环都吐了出来，所以这一次有完整的录像。

经过是这样的：

1. 一个 codex 子代理起了 `find /home -path '*<file>'`，35 秒没有结果，Ctrl-C 没能停下来，于是 kill 了它。
2. find 当时有一个 READDIR 在途，客户端立刻发 LOCAL_INV，作废了 rkey 0x400bc782。
3. 服务端 552 字节的回复用 RDMA_WRITE 晚到了，正好撞上这个 rkey。

对得上的细节：服务端出错 WQE 的下标 0x6c68，就是 cqe_dump 里的 wqe_counter。客户端的 QP 148 就是 0x94。客户端 RQ 收到的回复比服务端 RQ 收到的请求正好少 1 条。

这个窗口是毫秒级的。kill 要落在一个 RPC 发出之后、回复到达之前，而且回复要晚到毫秒以上才会出事。命中 ARC 的数据读，回复是微秒级的，很难撞上。目录和元数据操作在服务端排队时，正好是毫秒级。那时的 agent 起扫描、中途变卦、kill 是日常操作，所以这种事每天都有几次。

这一次连接正常重建，没有挂死。想拿到这种级别的证据，必须事发前就开好固件 tracepoint，见 [A6](#a6)。

## A4 `dump_cqe ... WC error: 4, Message: local protection error` {#a4}

```text
2026-01-12T23:54:58+0000 villa-super-server-34 kernel: infiniband mlx5_0: dump_cqe:277:(pid 4387): WC error: 4, Message: local protection error
2026-01-12T23:54:58+0000 villa-super-server-34 kernel: cqe_dump: 00000000: 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
2026-01-12T23:54:58+0000 villa-super-server-34 kernel: cqe_dump: 00000010: 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
2026-01-12T23:54:58+0000 villa-super-server-34 kernel: cqe_dump: 00000020: 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
2026-01-12T23:54:58+0000 villa-super-server-34 kernel: cqe_dump: 00000030: 00 00 00 00 a9 00 56 04 00 00 00 86 4d 2b 49 e3
```

客户端 node34（Ubuntu 6.8，DOCA DKMS）在 1 月出过一次。按 [A2](#a2) 的偏移来解：vendor syndrome 是 0x56，syndrome 0x04 是 LOCAL_PROT_ERR，QPN 是 0x86，op_own 高 4 位是 0xe，表示 responder 一侧的错误 CQE。客户端在自己的 CQ 上拿到了本地保护错误，比 [A1](#a1) 少见得多。只有这一个样本，按 A1 看待。

## A5 `QP N error: success (0x0 0x0 0x0)` {#a5}

```text
2026-04-07T14:51:37+0000 villa-super-server-34 kernel: mlx5_0/1: QP 21135 error: local protection error (0x3a 0x0 0x93)
2026-04-07T14:51:37+0000 villa-super-server-34 kernel: mlx5_0/1: QP 21133 error: success (0x0 0x0 0x0)
2026-04-07T14:51:37+0000 villa-super-server-34 kernel: mlx5_0/1: QP 21143 error: success (0x0 0x0 0x0)
```

同一批出错的 QP 里，有几条也收到了致命事件，但读出的 syndrome 全为 0，于是印成了 success。它总和 [A1](#a1) 同一秒出现，是 A1 成串爆发的一部分，本身无害。我们在 Ubuntu 6.8 加 DOCA DKMS 的 node32、node34 上见过。QP 号涨到两万多，说明连接已经被反复重建过很多次。

## A6 `FWTracer: Events were lost` {#a6}

```text
2026-04-18T00:03:18+08:00 villa-Super-Server-33 kernel: mlx5_0/1: QP 247 error: local protection error (0x3a 0x0 0x93)
2026-04-18T00:03:18+08:00 villa-Super-Server-33 kernel: mlx5_core 0000:c2:00.0: mlx5_fw_tracer_handle_traces:821:(pid 337755): FWTracer: Events were lost
```

网卡固件往自己的 trace 环里写事件，驱动没来得及取走，旧事件被覆盖了。QP 出错时固件会写一大串内部事件，所以它几乎总是和 [A1](#a1)、[A2](#a2) 同一秒出现，客户端和服务端都有。本身是良性噪声。

它说明固件手里本来有现场，只是丢了。想要固件视角的现场，就在事发前单开一个 ftrace instance，打开 `events/mlx5/mlx5_fw`，把 `trace_pipe` 落到本地盘。[A3](#a3) 那次就是这样拿到的。

## A7 `svcrdma_wc_send_err ... RNR_RETRY_EXC_ERR (13/0x87)` {#a7}

```text
# node23 ftrace（rdma instance），2026-06-12 16:50:17，记录时只保留了关键字段
svcrdma_wc_send_err: ... RNR_RETRY_EXC_ERR (13/0x87)
# 客户端 node33 的 dmesg：同一时段没有任何输出
```

这是服务端 node23（6.17）的 tracepoint，客户端是 node33（6.12.85），/home 走 RDMA，也是 6/12 第一次挂死的起点。

服务端发 RPC 回复（Send）时，客户端一直回 RNR NAK，意思是接收队列里没有可用的 receive buffer。重试次数用完后，服务端的 QP 出错，连接被拆掉。13 是 `IB_WC_RNR_RETRY_EXC_ERR`，0x87 是 vendor 码。当时客户端正被 codex 写 SQLite 的风暴压着（[C2](./hung-task#c2)）。连接拆掉之后，客户端进入和 LPE 之后一样的死局，16:51 起出现了 36 个 D 进程。

这一次两端的 dmesg 都没有 RDMA 报错，只有服务端的 svcrdma tracepoint 里看得到。客户端挂了、两边日志却都干净的时候，就去服务端开这个 tracepoint。

## A8 `xprt_rdma_connect_worker [rpcrdma] hogged CPU for >10000us` {#a8}

```text
2026-04-07T09:37:21+0000 villa-super-server-32 kernel: workqueue: xprt_rdma_connect_worker [rpcrdma] hogged CPU for >10000us 4 times, consider switching to WQ_UNBOUND
2026-04-07T17:48:15+0000 villa-super-server-32 kernel: workqueue: xprt_rdma_connect_worker [rpcrdma] hogged CPU for >10000us 512 times, consider switching to WQ_UNBOUND
2026-04-07T14:25:38+0000 villa-super-server-32 kernel: workqueue: nfs4_renew_state [nfsv4] hogged CPU for >10000us 128 times, consider switching to WQ_UNBOUND
2026-04-09T03:38:35+0000 villa-super-server-32 kernel: workqueue: rpcrdma_mr_refresh_worker [rpcrdma] hogged CPU for >10000us 4 times, consider switching to WQ_UNBOUND
2026-04-09T03:42:30+0000 villa-super-server-32 kernel: workqueue: ib_cq_poll_work [ib_core] hogged CPU for >10000us 4 times, consider switching to WQ_UNBOUND
```

这是 6.5 起加入的 workqueue CPU 占用检测：某个 per-CPU workqueue 回调单次占 CPU 超过 10 ms，计数到 4、8、16 这样的 2 的幂才打一次。客户端在 6.8 和 6.12 上都有。

`xprt_rdma_connect_worker` 一天之内翻到 512，说明 RDMA 连接在被反复重建，node32 那天同时有成串的 [A1](#a1)。`nfs4_renew_state` 跟着一起翻倍，说明续租也在跟着反复跑。

它本身不用管，可以当作重连风暴的指示器。看到 `xprt_rdma_connect_worker` 的计数快速翻倍，就去查 A1 和 mountstats 里的 `connect_count`。

## A9 `rpcrdma: disagrees about version of symbol` {#a9}

```text
2026-04-13T22:09:45+08:00 villa-Super-Server-33 kernel: rpcrdma: disagrees about version of symbol ib_unregister_client
2026-04-13T22:09:45+08:00 villa-Super-Server-33 kernel: rpcrdma: Unknown symbol ib_unregister_client (err -22)
2026-04-13T22:09:45+08:00 villa-Super-Server-33 kernel: rpcrdma: disagrees about version of symbol rdma_rw_ctx_destroy
```

这是第一次在 Debian 13（6.12）上装 DOCA OFED 时出现的，node23 上还有同类的 `mlx5_fwctl: disagrees about version of symbol mlx5_cmd_do`。rpcrdma.ko 和已经加载的 ib_core、rdma_cm 出自两套构建，一套是 DKMS，一套是 inbox，符号 CRC 对不上，模块加载失败，RDMA 挂载根本起不来。这是安装问题，和挂死无关。

解决办法是把整条 RDMA 栈统一成一套：要么全用 DOCA DKMS，要么 purge 掉 DKMS 包，全部回到 inbox。
