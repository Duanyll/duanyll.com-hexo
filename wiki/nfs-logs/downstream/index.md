---
title: NFS 日志图鉴 - 下游症状和噪声
layout: wiki
wiki: docs-nfs-logs
order: 1008
---

这一页是挂死之后在别处冒出来的东西，以及排查时常见、但可以忽略的行。

## G1 关机卡在 NFS 卸载：`Failed unmounting` / `Waiting for process` {#g1}

```text
# node33 BMC 控制台，2026-04-20，摘自当时的记录
[FAILED] Failed unmounting home-<user>.mount - /home/<user>.
[FAILED] Failed unmounting home.mount - /home.
watchdog: watchdog0: watchdog did not stop!
systemd-shutdown[1]: Waiting for process: 482248 (slurmstepd), 509306 (slurmstepd)
rpc_check_timeout: 8 callbacks suppressed
```

```text
2026-06-12T20:22:59+08:00 villa-Super-Server-33 kernel: rpc_check_timeout: 1849 callbacks suppressed
2026-06-12T20:22:59+08:00 villa-Super-Server-33 systemd-shutdown[1]: Syncing filesystems and block devices - timed out, issuing SIGKILL to PID 96137.
```

D 态进程退不出，NFS 卸载不掉，`sync` 也卡在 NFS 的 superblock 上。这是永久挂死的后果。

已经挂死的机器，不要用 `systemctl reboot`。重启方法见[总览](./overview#reboot)。

## G2 slurm：`Kill task failed` {#g2}

```text
# 摘自当时的记录
slurmstepd: JOB NOT ENDING WITH SIGNALS
Kill task failed
slurm_send_node_msg: slurm_bufs_sendto(msg_type=RESPONSE_SLURM_RC) failed: Unexpected missing socket error
```

slurmstepd 杀不掉 D 态的任务，超过 UnkillableStepTimeout 以后，节点被自动 DRAIN，原因写的是 Kill task failed。如果 slurmd 自己的 RPC 线程也被 NFS 拖住，控制器会把节点标成 NOT_RESPONDING，其实 slurmd 进程还活着。

6/23 node33 那次 drain 的导火索是一个不相干的交互作业：它被取消后，step 收尾时要碰已经挂死的 /home。所以看到 Kill task failed，要先查这台机器的 NFS，而不是先查作业。

## G3 启动和模块加载的良性噪声 {#g3}

```text
2026-04-20T21:56:39+08:00 villa-Super-Server-33 kernel: RPC: Registered rdma transport module.
2026-04-20T21:56:39+08:00 villa-Super-Server-33 kernel: RPC: Registered rdma backchannel transport module.
2025-11-29T17:23:34+08:00 villa-Super-Server-11 kernel: NFSD: starting 90-second grace period (net effffff9)
2026-05-12T21:04:13+08:00 villa-Super-Server-36 kernel: NFSD: no clients to reclaim, skipping NFSv4 grace period (net effffff9)
2026-05-14T15:59:08+0800 villa-Super-Server-25 kernel: nfs: Deprecated parameter 'intr'
2025-12-21T15:33:59+08:00 villa-Super-Server-23 kernel: svcrdma: svcrdma is obsoleted, loading rpcrdma instead
2026-04-28T14:29:33+0000 villa-super-server-32 kernel: nfs: RPC call returned error 512
```

这些都可以忽略：

- 前两行是 rpcrdma 模块加载；
- 两条 NFSD 是 nfsd 启动时的 grace period，`net effffff9` 是初始网络命名空间；
- `intr` 是一个早已过时的挂载参数；
- svcrdma 已经并入了 rpcrdma；
- `RPC call returned error 512`：等 RPC 的进程收到了信号（ERESTARTSYS）。
