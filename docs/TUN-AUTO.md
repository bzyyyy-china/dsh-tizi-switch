# dsh-tizi-switch — TUN 自动切换（2.2.0）

在原有「梯子开关」基础上增加了 **TUN 模式感知与自动切换**。

## 为什么需要

原来的插件只管应用层 HTTP 代理（7890 等）。当代理客户端切到 **TUN 模式**（网卡层接管流量）时：

- 应用层代理变得多余（流量已经走虚拟网卡），双层代理没有意义；
- 更糟的是，切换 TUN 的瞬间路由会变化，应用层代理指向的端口/路由一旦失效，正在进行的请求会卡死；
- 关掉 TUN 后，如果没有应用层代理，DSH 又会上不了网，需要人工再来切一次。

## 做了什么

插件现在每 3 秒用 **纯本地** 方式（`os.networkInterfaces()`，一次本地系统调用，**完全不走网络**）检查是否有 TUN 虚拟网卡：

- **TUN 开启**（检测到 198.18.x.x 网段或 FlClash/Clash/mihomo/TUN 等虚拟网卡）→ 自动释放应用层代理，保持直连，让网卡层接管。切换瞬间不再卡死。
- **TUN 关闭** → 自动重新探测并恢复应用层代理，DSH 继续能翻墙。

因为检测不走网络，探测器本身永远不会因为路由变化而挂起。

## 用户可控

在 profile 的 `cordis.patch.yml` 里，该插件这一行的 `config` 支持：

```yaml
- insert:
    - id: tizi-switch
      name: dsh-tizi-switch
      config:
        autoTun: true       # 默认 true，设为 false 关闭自动切换
        tunWatchMs: 3000    # 检查间隔，默认 3000ms；设 0 关闭轮询
        port: 7890          # 可选，固定端口；不写则自动探测
```

- 手动 `proxy_off` 会设为「手动强制直连」，此后即使 TUN 关闭也不会自动恢复代理；手动 `proxy_on` 会设为「手动强制代理」，即使 TUN 开启也保持代理；调 `proxy_auto` 交还自动管理。
- `proxy_status` 会显示当前 TUN 状态和自动切换的最后动作。

## 判定规则

满足任一条件即认为 TUN 开启：

1. 存在 `198.18.0.0/15` 网段的 IPv4 地址（Clash / mihomo / sing-box / FlClash 的 TUN 默认网段）；
2. 网卡名匹配 `FlClash|Clash|mihomo|singTun|sing-box|Meta Tunnel|WARP` 且有非回环（`!internal`）IPv4 地址（通用 `tun*` / `utun*` 网卡名仅在同时处于 `198.18.0.0/15` 网段时识别，避免误判 OpenVPN `tun0` 或系统隧道接口）。

真实物理网卡（如 192.168.x.x 以太网）不会命中，因此不会误判。
