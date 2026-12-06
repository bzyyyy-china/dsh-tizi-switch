/**
 * 梯子开关 — runtime proxy switcher for DeepSeek Harness.
 *
 * The launcher resolves one proxy policy from the environment before the first plugin loads, so a
 * user who starts DSH with the proxy client off stays direct for the whole process. This plugin
 * reuses the documented `@deepseek-ai/dsh-http-proxy` API — whose install returns a disposer — to
 * swap the process-wide undici dispatcher while the session keeps running.
 *
 * The plugin does not assume a port. Users run Clash Verge, v2rayN, sing-box, or a bare shadowsocks
 * client, and each publishes a different port; a fixed default silently fails for everyone else.
 * `detect.js` asks this machine instead: it reads the environment and the Windows system proxy,
 * probes the default ports of the common clients, and finally scans the listening ports. A port is
 * only accepted when it answers the HTTP CONNECT preamble, so a local web server is never mistaken
 * for a proxy.
 *
 * Nothing here touches the operating system's proxy settings, and no request leaves through the
 * proxy unless the user explicitly turns the switch on.
 *
 * Modules are imported through `DSH_INSTALL_DIR` rather than by bare specifier: a locally linked
 * bundle sits outside the install tree, and the profile's own node_modules holds only its own
 * bundles, so Node would not resolve `@deepseek-ai/*` from here.
 * @module dsh-tizi-switch
 */

import { connect } from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectProxyEndpoint, describeProbe, probeEndpoint } from './detect.js'

export const name = 'tizi-switch'
export const inject = ['tools']

/**
 * The `@deepseek-ai/*` directory holding the harness's own packages.
 *
 * `DSH_INSTALL_DIR` names the `@deepseek-ai/dsh` package directory itself, whose sibling packages
 * sit in its grandparent's `node_modules`: `<root>/node_modules/@deepseek-ai/dsh` → `<root>/node_modules`.
 */
function installNodeModules() {
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir !== undefined && installDir !== '') {
    // <nm>/@deepseek-ai/dsh -> <nm>
    return join(installDir, '..', '..')
  }
  return join(process.execPath, '..', 'resources', 'app.asar', 'dsh', 'node_modules')
}

/**
 * Import one package from the harness installation.
 * @param specifier - the `@deepseek-ai/*` package name.
 * @param entry - that package's module entry, relative to its directory.
 * @returns the imported module namespace.
 */
async function importInstalled(specifier, entry) {
  const dir = join(installNodeModules(), ...specifier.split('/'))
  return await import(pathToFileURL(join(dir, entry)).href)
}

/**
 * Wait until a TCP connection to `host:port` opens or fails, without leaving a socket behind.
 *
 * This is the cheap liveness check used by the health poll. Detection is a heavier question — it
 * has to prove the port is a proxy, not merely that something listens — and lives in `detect.js`.
 * @param host - proxy host.
 * @param port - proxy HTTP port.
 * @param timeoutMs - budget for the whole probe.
 * @returns whether something accepted the connection.
 */
function probePort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const socket = connect({ host, port })
    const finish = (ok) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

/** The proxy address this plugin installs. */
const DEFAULT_PROXY = { host: '127.0.0.1', port: 7897 }

/**
 * TUN (virtual network interface) detection — purely local, no network I/O.
 *
 * When a proxy client runs in TUN mode it captures traffic at the network-layer
 * via a virtual adapter, so an application-layer HTTP proxy is redundant: DSH
 * should stay direct and let the adapter route. When TUN is off, DSH needs the
 * app-layer proxy again. Detection must never touch the network: a probe that
 * goes through the very route being torn down is what makes a TUN toggle hang
 * an in-flight request. `os.networkInterfaces()` is a local syscall and cannot
 * block on routing.
 *
 * Two independent signals are used, either one is enough:
 *   1. A virtual adapter with an address in 198.18.0.0/15 — the default TUN
 *      subnet of Clash / mihomo / sing-box / FlClash.
 *   2. A well-known TUN adapter name carrying a usable IPv4 address.
 *
 * Real physical adapters (e.g. 192.168.x.x Ethernet) never match either rule.
 * @returns the active TUN adapter description, or `undefined` when none is up.
 */
function detectTun() {
  let ifaces
  try {
    ifaces = os.networkInterfaces()
  } catch {
    return undefined
  }
  const tunName = /^(flclash|clash|mihomo|singtun|sing-box|meta[\s-]?tunnel|warp)/i
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue
    const ipv4 = addrs.find((a) => a.family === 'IPv4' && !a.internal)
    if (ipv4 === undefined) continue
    // Signal 1: default TUN subnet used by Clash-family clients. The range is
    // 198.18.0.0/15, i.e. 198.18.x.x AND 198.19.x.x — matching only the first
    // half silently misses clients that pick the upper half.
    if (/^198\.(18|19)\./.test(ipv4.address)) {
      return { name, address: ipv4.address }
    }
    // Signal 2: known virtual-adapter name.
    if (tunName.test(name)) {
      return { name, address: ipv4.address }
    }
  }
  return undefined
}

/**
 * Minimum gap between two detection passes triggered by a cached miss.
 *
 * A miss means the client was not running when the plugin last looked, and the common case is that
 * the user started DSH first and the client second — so the next `proxy_on` must look again, or the
 * plugin stays useless for the rest of the process. Retrying on every call would re-sweep the fifteen
 * known ports on each press, so a short cooldown collapses a burst of attempts into one pass while
 * still letting a genuine retry through.
 *
 * The value is small on purpose. It only has to absorb a double-click or a scripted burst; a user who
 * starts the client and asks again a second later should not be told to try again later. A pass is a
 * handful of loopback connects, so even a few per minute cost nothing worth protecting.
 */
const RETRY_COOLDOWN_MS = 1500

/**
 * After this many consecutive misses, discovery slows down — it does NOT stop.
 *
 * A miss means no proxy answered. Repeated misses are normal: DSH often starts before the proxy
 * client. Slowing down keeps a scripted caller from sweeping ports continuously, while still
 * letting a proxy that starts later be found without restarting DSH.
 *
 * The earlier designs both got this wrong in the same way. Upstream 1.2.1 used a one-shot allowance
 * that the first miss consumed. The 2.0 rewrite counted every pass and stopped at ten. Either way a
 * proxy that appeared after the budget was spent stayed invisible for the rest of the process —
 * exactly the "DSH started first, client started second" case the plugin exists to serve.
 *
 * So the budget now only raises the cooldown. There is no state in which discovery is disabled.
 */
const MISSES_BEFORE_SLOWDOWN = 10

/**
 * Cooldown used once MISSES_BEFORE_SLOWDOWN is reached. Long enough that a loop cannot hammer
 * fifteen loopback connects per second, short enough that a person who starts their client and
 * tries again a moment later is not told to wait.
 */
const SLOW_RETRY_COOLDOWN_MS = 60_000

/**
 * Validate and normalise the row's config. Declared here so a deployment can override the proxy
 * address from `cordis.patch.yml` without editing this file.
 *
 * `port` is optional on purpose: leaving it out selects automatic detection, which is the only
 * setting that works across the different proxy clients.
 * @param raw - the row's `config` object, possibly empty.
 * @returns the effective settings.
 */
function readConfig(raw) {
  const host = typeof raw?.host === 'string' && raw.host !== '' ? raw.host : DEFAULT_PROXY.host
  // `0`, a non-integer, or an absent value all mean "detect".
  const port = Number.isInteger(raw?.port) && raw.port > 0 && raw.port <= 65535 ? raw.port : undefined
  const probeTimeoutMs = Number.isInteger(raw?.probeTimeoutMs) && raw.probeTimeoutMs > 0
    ? raw.probeTimeoutMs
    : 400
  // 0 disables the health check, leaving the switch on until the user turns it off.
  const healthCheckMs = Number.isInteger(raw?.healthCheckMs) && raw.healthCheckMs >= 0
    ? raw.healthCheckMs
    : 3000
  // Scanning every listening port is opt-in. It produces the best result but looks like port
  // scanning to antivirus software and endpoint agents, so the plugin does not do it unless the user
  // asks for it. The 15 known default ports cover the clients people actually run.
  const scanListeningPorts = raw?.scanListeningPorts === true
  // How many ports detection reports. The full list belongs in the report the user asks for, not in
  // every switch, so `proxy_status` shows the tail while `proxy_detect` shows everything.
  const reportLimit = Number.isInteger(raw?.reportLimit) && raw.reportLimit > 0 ? raw.reportLimit : 5
  // Auto-TUN: when a TUN adapter is up, keep DSH on direct connections (the adapter
  // already routes everything); when it goes away, restore the app-layer proxy.
  // Enabled by default, opt out with `autoTun: false` in cordis.patch.yml.
  const autoTun = raw?.autoTun !== false
  // How often to re-check the TUN adapter while the feature is on. Toggling TUN is
  // rare, so a few seconds is plenty; 0 disables the watcher (check only on switch).
  const tunWatchMs = Number.isInteger(raw?.tunWatchMs) && raw.tunWatchMs >= 0
    ? raw.tunWatchMs
    : 3000
  // Escape hatch used by the test suite to isolate detection from the machine's own proxy, so a case
  // that needs "nothing is running" can actually have that. It is not documented for users: the
  // supported way to pin an address is `port`, and the supported way to widen the search is
  // `scanListeningPorts`.
  const detectOptions = raw?.detectOptions !== null && typeof raw?.detectOptions === 'object'
    ? raw.detectOptions
    : undefined
  return { host, port, probeTimeoutMs, healthCheckMs, scanListeningPorts, reportLimit, autoTun, tunWatchMs, detectOptions }
}

/**
 * Render detection results as the lines a report is made of.
 * @param detection - the result object from {@link detectProxyEndpoint}.
 * @param limit - how many lines to include; `0` or less includes everything.
 * @returns one line per reported candidate, the usable port first.
 */
function formatDetection(detection, limit) {
  const interesting = detection.results.filter((result) => result.kind !== 'closed')
  const shown = limit > 0 ? interesting.slice(0, limit) : interesting
  const lines = shown.map((result) => {
    const kind = describeProbe(result)
    const where = result.source === undefined ? '' : `，来源：${result.source}`
    return `  · ${result.host}:${result.port} — ${kind}${where}`
  })
  if (limit > 0 && interesting.length > shown.length) {
    lines.push(`  … 另有 ${interesting.length - shown.length} 个端口未显示`)
  }
  return lines
}

/**
 * Register the four proxy tools.
 * @param ctx - registrant context carrying the tool registry.
 * @param rawConfig - deployment's proxy address and probe budget.
 */
export async function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)
  // Resolved before registering so every tool is in the registry when this promise settles.
  const { defineTool } = await importInstalled('@deepseek-ai/dsh-tools', 'lib/index.js')

  // The active installation: `undefined` while the switch is off. The disposer lives here because
  // turning the switch off must run it, and turning it on again installs a fresh policy.
  let active
  let disposed = false
  let installChain = Promise.resolve()

  const withInstallLock = (fn) => {
    const run = installChain.then(fn, fn)
    installChain = run.catch(() => {})
    return run
  }

  // The health timer that drops the proxy when the client disappears. Registered as an effect so
  // unloading the plugin also stops the timer.
  let healthTimer

  // Auto-TUN state. `tunTimer` polls the (local-only) adapter state; `tunState` remembers what the
  // reconciler last decided, for the status report.
  let tunTimer
  let tunState = { active: false, name: undefined, action: '未启用自动 TUN' }

  // A manual override that outranks automatic TUN reconciliation, so a person who explicitly asks
  // for a routing decision keeps it instead of watching the watcher undo it a second later:
  //   `undefined` — automatic: follow the TUN adapter.
  //   `'on'`      — forced proxy: keep the app-layer proxy installed even while TUN is up. This is
  //                 legitimate, not a mistake: TUN and an app-layer proxy *can* coexist, and
  //                 forcing the proxy is how a person checks which path a request actually takes.
  //   `'off'`     — forced direct: never install the proxy, even when TUN goes away.
  // `proxy_on` and `proxy_off` set it; any call that returns control to automatic clears it.
  let manualOverride
  // Re-entrancy guard. `reconcileTun` awaits endpoint discovery, which can outlast the poll
  // interval; without this two overlapping runs could both see `active === undefined` and install
  // two proxies, leaking the first disposer.
  let reconciling = false

  // Where detection last found the proxy, so the report can say whether the address was configured,
  // discovered, or is simply the built-in default.
  let resolvedBy = config.port === undefined ? '未探测（自动检测）' : '配置指定'

  /** The address currently in effect; configured, or discovered by the load-time detection. */
  let effective = config.port === undefined
    ? undefined
    : { host: config.host, port: config.port }

  // Cached answers. `detected` holds the whole discovery result; `detecting` is the run in flight,
  // shared by every caller that arrives while it is going; `configuredVerdict` holds the verdict on a
  // port the user pinned; `lastDetectionAt` paces the re-detection a cached miss may trigger.
  let detected
  let detecting
  let configuredVerdict
  let configuredProbing
  let lastConfiguredProbeAt = 0
  let lastDetectionAt = 0

  // How many times detection has run in this process, exposed in the report so a user can confirm the
  // plugin probes at load rather than on every switch.
  let detectionRuns = 0
  // Consecutive detection misses. Reset by any successful detection; raises the cooldown once
  // MISSES_BEFORE_SLOWDOWN is reached, but never disables discovery.
  let consecutiveMisses = 0
  // Whether the one allowed scan pass has been spent. Exposed in the report for the same reason: a
  // user worried about antivirus flags can see it is used at most once.
  let scanUsed = false

  /**
   * Drop the installed proxy and return to direct connections.
   *
   * Clears the timer first: the poll that noticed the failure must not keep running while the
   * switch is off, or it would keep probing a client the user already closed.
   * @returns when the proxy has been released.
   */
  const release = () => {
    if (healthTimer !== undefined) {
      clearInterval(healthTimer)
      healthTimer = undefined
    }
    const current = active
    if (current === undefined) return
    active = undefined
    // The disposer restores the dispatcher synchronously at its head; only the trailing close
    // waits, and a proxy client that just vanished has nothing left to drain.
    void current.dispose().catch(() => {})
  }

  // Unloading the plugin must not leave a proxy installed behind a disposed registration, nor a
  // timer probing a port nobody asked about any more.
  ctx.effect(() => () => {
    disposed = true
    if (tunTimer !== undefined) { clearInterval(tunTimer); tunTimer = undefined }
    release()
  })

  const proxyUrlFor = (endpoint) => `http://${endpoint.host}:${endpoint.port}`

  /**
   * Install the app-layer proxy without going through the user-facing proxy_on tool, so the
   * auto-TUN reconciler can restore the proxy silently. Shares the exact same installation path.
   */
  const installProxy = async (endpoint, expectedOverride) => {
    if (disposed || manualOverride !== expectedOverride || active !== undefined) return undefined
    const proxyUrl = proxyUrlFor(endpoint)
    const proxyPackage = await importInstalled('@deepseek-ai/dsh-http-proxy', 'lib/index.js')
    if (disposed || manualOverride !== expectedOverride || active !== undefined) return undefined
    const env = {
      get: (key) => {
        if (key === 'http_proxy' || key === 'HTTP_PROXY') return { value: proxyUrl }
        if (key === 'https_proxy' || key === 'HTTPS_PROXY') return { value: proxyUrl }
        return undefined
      },
    }
    const dispose = await proxyPackage.installProxyFromEnvironment(env, () => {})
    // Re-check after the async install: if the plugin unloaded or the user switched modes while
    // `installProxyFromEnvironment` was awaiting, dispose immediately instead of leaking.
    if (disposed || manualOverride !== expectedOverride || active !== undefined) {
      void dispose().catch(() => {})
      return undefined
    }
    effective = endpoint
    active = { proxyUrl, dispose }
    startHealthCheck()
    return proxyUrl
  }

  /**
   * The auto-TUN reconciler. This is the heart of the feature:
   *   - TUN adapter UP   → the network layer already routes everything; keep DSH on direct
   *     connections by releasing any installed app-layer proxy. This avoids a redundant double
   *     proxy and, critically, avoids DSH hanging when the user toggles TUN (a proxy pointed at a
   *     route that just disappeared is exactly what stalls in-flight requests).
   *   - TUN adapter DOWN → restore the app-layer proxy so DSH can still reach the internet.
   *
   * Detection is purely local (os.networkInterfaces) and never touches the network, so this
   * reconciler can never itself hang on a route change.
   *
   * A manual override outranks this reconciler entirely (see `manualOverride`). That is what keeps
   * an explicit `proxy_on` alive while TUN is up instead of being undone on the next tick, and what
   * makes `proxy_off` stick when TUN is down.
   *
   * @param force - skip the change-detection guard (used at load time).
   */
  const reconcileTun = async (force = false) => {
    if (!config.autoTun) return
    if (reconciling) return
    reconciling = true
    try {
      await reconcileTunInner(force)
    } finally {
      reconciling = false
    }
  }

  const reconcileTunInner = async (force = false) => {
    if (!config.autoTun) return
    // Honour a manual override without touching an installed proxy: the person asked for this
    // routing, and overriding it is exactly the bug this branch exists to prevent.
    if (manualOverride !== undefined) {
      const tun = detectTun()
      const tunLabel = tun === undefined ? 'TUN 未开启' : `TUN 开启（${tun.name}）`
      tunState = manualOverride === 'on'
        ? { active: tun !== undefined, name: tun?.name, action: `手动强制代理，不受 ${tunLabel} 影响` }
        : { active: tun !== undefined, name: tun?.name, action: `手动强制直连，不受 ${tunLabel} 影响` }
      return
    }
    const tun = detectTun()
    const up = tun !== undefined
    const wasUp = tunState.active

    if (up) {
      // Only act on the transition into TUN. Staying in TUN mode changes nothing.
      if (!force && wasUp) return
      // TUN is handling routing — release the app-layer proxy if one is installed.
      if (active !== undefined) release()
      tunState = { active: true, name: tun.name, action: 'TUN 生效，保持直连（已释放应用层代理）' }
      return
    }

    // A proxy is already installed and TUN is still off: nothing to do. This is the steady state
    // that makes the watcher cheap — a tick that finds the expected world returns immediately.
    if (active !== undefined) {
      if (!force && !wasUp) return
      tunState = { active: false, name: undefined, action: `TUN 已关闭，代理 ${active.proxyUrl} 仍在运行` }
      return
    }

    // No proxy installed and TUN is off. This covers three cases, and all three must reach
    // `resolveEndpoint` rather than returning early on "no state change":
    //   1. the transition out of TUN;
    //   2. load time with TUN never enabled;
    //   3. the proxy client started AFTER DSH — the common one. `resolveEndpoint` is cheap here
    //      because it re-probes only a cached port and honours its own cooldown, so retrying each
    //      tick does not turn into a port scan.
    const { endpoint } = await resolveEndpoint()
    if (disposed || manualOverride !== undefined) return
    if (endpoint === undefined) {
      if (force || wasUp || tunState.action !== 'TUN 已关闭，但未探测到可用 HTTP 代理，保持直连') {
        tunState = { active: false, name: undefined, action: 'TUN 已关闭，但未探测到可用 HTTP 代理，保持直连' }
      }
      return
    }
    try {
      const url = await withInstallLock(async () => {
        if (disposed || manualOverride !== undefined || active !== undefined) return undefined
        const nowTun = detectTun()
        if (nowTun !== undefined) {
          tunState = { active: true, name: nowTun.name, action: 'TUN 生效，保持直连（已释放应用层代理）' }
          return undefined
        }
        return await installProxy(endpoint, undefined)
      })
      if (url === undefined) return
      resolvedBy = config.port !== undefined ? '配置指定' : `自动探测（${endpoint.source ?? '探测'}，随 TUN 自动恢复）`
      tunState = { active: false, name: undefined, action: `TUN 已关闭，已自动恢复代理 ${url}` }
    } catch {
      tunState = { active: false, name: undefined, action: 'TUN 已关闭，代理安装失败，保持直连' }
    }
  }

  // One probe shared by every tool, so status and switching never disagree about the port.
  const reachable = () => (effective === undefined
    ? Promise.resolve(false)
    : probePort(effective.host, effective.port, config.probeTimeoutMs))

  /**
   * Ask this machine where its proxy is.
   *
   * Detection runs once at load and its answer is cached. Re-running it on every `proxy_on` would be
   * both wasteful and alarming: enumerating every listening port repeatedly in one process is exactly
   * the pattern endpoint-tracking software treats as a port scan, and this plugin has no business
   * looking like that.
   *
   * The one case worth retrying is a load-time miss. DSH is often started before the proxy client, so
   * a cached failure would leave the plugin useless for the rest of the process even after the client
   * comes up. A retry therefore re-reads the environment, the system proxy, and the known ports — but
   * only once per process, and only after a failure, so the scan pass can never repeat.
   *
   * A configured port is still verified, because pointing the dispatcher at a dead port turns every
   * outbound request into `ECONNREFUSED` — the failure this plugin exists to prevent.
   * @returns the endpoint to use, the verdict on a configured port, and the detection result.
   */
  const resolveEndpoint = async ({ refreshOnMiss = false } = {}) => {
    if (config.port !== undefined) {
      if (configuredProbing !== undefined) {
        configuredVerdict = await configuredProbing
      } else {
        const isUsable = configuredVerdict?.kind === 'http-proxy'
        const cooled = Date.now() - lastConfiguredProbeAt >= RETRY_COOLDOWN_MS
        if (configuredVerdict === undefined || refreshOnMiss || (!isUsable && cooled)) {
          lastConfiguredProbeAt = Date.now()
          configuredProbing = probeEndpoint(config.host, config.port, config.probeTimeoutMs)
          try {
            configuredVerdict = await configuredProbing
          } finally {
            configuredProbing = undefined
          }
        }
      }
      return {
        endpoint: configuredVerdict.kind === 'http-proxy'
          ? { host: config.host, port: config.port }
          : undefined,
        configuredProbe: configuredVerdict,
        detection: undefined,
      }
    }
    // A cached success stands while its port still answers. A cached address whose port has gone quiet
    // is re-detected, because the user may have switched clients and the new one listens elsewhere;
    // without this the plugin would refuse forever while a working proxy was running. A cached miss is
    // re-detected too: DSH is usually started before the client, so refusing on the strength of a
    // load-time miss would leave the plugin useless for the rest of the process.
    //
    // Rate is governed by a cooldown rather than a one-shot allowance. A one-shot allowance sounds
    // stricter, but it is spent by the first failed attempt, so a user who tries once before starting
    // the client could never succeed afterwards — a bug this shipped with. The cooldown instead
    // collapses a burst of presses into one pass and still allows a real retry seconds later.
    //
    // No retry scans. The scan pass is the behaviour that looks like port scanning, so it runs at
    // most once per process, on the very first detection and only if the user enabled it.
    //
    // An in-flight run is shared rather than started again. `apply` kicks off detection in the
    // background so a mount is not delayed by it, which means the first tool call can arrive while
    // that run is still going; without this check it would start a second sweep immediately.
    if (detecting !== undefined) {
      detected = await detecting
      return { endpoint: detected.endpoint, configuredProbe: undefined, detection: detected }
    }
    // Is the cached answer still true? A cached endpoint that no longer answers must not be installed.
    const cachedStale = detected !== undefined && detected.endpoint !== undefined
      && !await probePort(detected.endpoint.host, detected.endpoint.port, config.probeTimeoutMs)
    // The budget counts only CONSECUTIVE misses. A success resets it, so a machine that ever sees a
    // working proxy never runs out of permission to look for one.
    // Discovery is never disabled: repeated misses only lengthen the cooldown. This is what makes
    // "start the client after DSH" work no matter how long DSH has been running without a proxy.
    const cooldownMs = consecutiveMisses >= MISSES_BEFORE_SLOWDOWN ? SLOW_RETRY_COOLDOWN_MS : RETRY_COOLDOWN_MS
    const cooled = Date.now() - lastDetectionAt >= cooldownMs
    const wantsDetect = detected === undefined || cachedStale || detected.endpoint === undefined
    // `refreshOnMiss` lets `proxy_detect` retry a cached miss immediately — a person running it is
    // explicitly asking "is there one now?". The slowdown cooldown still applies to automatic
    // callers, so this cannot be turned into a port scan by an agent in a loop.
    const mayRetry = wantsDetect && (cooled || (refreshOnMiss && detected?.endpoint === undefined))
    if (detected !== undefined && !mayRetry) {
      return { endpoint: detected.endpoint, configuredProbe: undefined, detection: detected }
    }
    detectionRuns += 1
    lastDetectionAt = Date.now()
    // The scan pass belongs to the first detection only. It is the expensive, alarming part, and the
    // point of caching is that the plugin never looks like a port scanner. Later runs — including the
    // re-detection after a client switch — read the environment, the system proxy, and the known
    // ports, which is enough to follow a client to any of its documented ports.
    const allowScan = config.scanListeningPorts && detectionRuns === 1
    if (allowScan) scanUsed = true
    detecting = detectProxyEndpoint({
      host: config.host,
      probeTimeoutMs: config.probeTimeoutMs,
      scanListeningPorts: allowScan,
      ...config.detectOptions,
    })
    try {
      detected = await detecting
    } finally {
      detecting = undefined
    }
    // A miss increments the consecutive counter; a hit clears it, so a machine that has a working
    // proxy can always detect it again later.
    consecutiveMisses = detected.endpoint === undefined ? consecutiveMisses + 1 : 0
    return { endpoint: detected.endpoint, configuredProbe: undefined, detection: detected }
  }

  /**
   * Watch the proxy port while the switch is on.
   *
   * The client can be closed at any moment, and once installed the policy points every request at
   * its port: a dead port fails each request with ECONNREFUSED in milliseconds. Polling is cheap
   * here because a loopback connect either answers or refuses almost immediately, and the poll is
   * the only way to notice a departure the plugin never controls.
   */
  const startHealthCheck = () => {
    if (healthTimer !== undefined) return
    // A zero budget means "leave the switch on until the user turns it off". Guard it here: passing
    // 0 straight to setInterval turns the health check into a busy loop that re-probes the port
    // hundreds of times a second, which is the opposite of the documented meaning.
    if (!(config.healthCheckMs > 0)) return
    healthTimer = setInterval(() => {
      if (active === undefined) return
      void reachable().then((up) => {
        // A probe that started while the switch was on must not release a newer installation.
        if (!up && active !== undefined) release()
      }).catch(() => {})
    }, config.healthCheckMs)
    // Never hold the process open just to poll a port.
    healthTimer.unref?.()
  }

  const textOutput = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  }

  ctx.tools.register(defineTool({
    name: 'proxy_status',
    description:
      'Report whether this Harness instance currently routes its outbound requests through the '
      + 'local proxy, which port it uses, and whether that proxy is reachable right now. '
      + 'Changes nothing.',
    parameters: {},
    output: textOutput,
    async execute() {
      const state = active === undefined ? '直连（未启用代理）' : `已启用代理 ${active.proxyUrl}`
      const address = effective === undefined
        ? '尚未探测（首次开启时自动探测）'
        : `${effective.host}:${effective.port}（${resolvedBy}）`
      const reach = effective === undefined ? '尚未探测' : (await reachable() ? '可连接' : '不可连接')
      const watch = config.healthCheckMs > 0
        ? `每 ${Math.round(config.healthCheckMs / 100) / 10} 秒探测一次已启用的端口，客户端退出后自动回直连`
        : '自动检测已关闭'
      const detection = config.port === undefined
        ? `自动探测（本次已探测 ${detectionRuns} 次；仅在加载时、端口失效时或客户端稍后启动时探测，`
          + `正常冷却 ${Math.round(RETRY_COOLDOWN_MS / 1000)} 秒`
          + `${consecutiveMisses >= MISSES_BEFORE_SLOWDOWN ? `，连续 ${consecutiveMisses} 次未找到已放缓至 ${Math.round(SLOW_RETRY_COOLDOWN_MS / 1000)} 秒（仍会重试）` : ''}，`
          + `${scanUsed ? '已用过一次全端口扫描' : '不做全端口扫描'}）`
        : '已指定端口，跳过全端口自动探测（未通时按冷却重探；调 proxy_detect 可检测该端口当前状态）'
      const tun = detectTun()
      const tunLine = config.autoTun
        ? `TUN 状态：${tun !== undefined ? `开启（${tun.name} ${tun.address}）` : '未开启'}\n`
          + `自动切换：${tunState.action}`
          + `${manualOverride === undefined ? '' : `（手动覆盖：${manualOverride === 'on' ? '强制代理' : '强制直连'}）`}\n`
          + `TUN 监听：${config.tunWatchMs > 0 ? `每 ${Math.round(config.tunWatchMs / 100) / 10} 秒检查一次网卡（纯本地，不走网络）` : '已关闭轮询'}`
        : 'TUN 自动切换：已关闭（cordis.patch.yml 中 autoTun: false）'
      return `当前状态：${state}\n代理地址：${address}\n端口连通性：${reach}\n端口来源：${detection}\n自动检测：${watch}\n${tunLine}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'proxy_detect',
    description:
      'Look for a local proxy client on this machine without changing anything: check the proxy '
      + 'environment, the Windows system proxy, the default ports of the common clients (Clash, '
      + 'v2rayN, sing-box, Shadowsocks), and finally every listening port. Reports which port is a '
      + 'usable HTTP proxy and why the others were rejected.',
    parameters: {},
    output: textOutput,
    async execute() {
      // Reuses the load-time result through the same path `proxy_on` uses. Probing separately here
      // would make the report disagree with what was actually installed, and would run the scan pass
      // a second time in one process.
      // `proxy_detect` is the tool a person runs precisely when they suspect the cached answer is
      // wrong, so it must not simply parrot a stale miss back at them. `resolveEndpoint` is asked to
      // re-look when the cache holds no endpoint; its own cooldown and consecutive-miss budget still
      // govern how often that can actually hit the network.
      const { configuredProbe, detection } = await resolveEndpoint({ refreshOnMiss: true })
      if (detection === undefined) {
        return `当前配置指定了端口 ${config.host}:${config.port}：${describeProbe(configuredProbe)}\n`
          + '自动探测没有启用。想改为自动探测，请从 profile 的 cordis.patch.yml 里删掉 port 一行。'
      }
      const lines = [`探测完成，用时 ${detection.durationMs} ms${detection.scanned ? '（含全端口扫描）' : ''}`]
      if (detection.endpoint !== undefined) {
        const source = detection.endpoint.source ?? '未知来源'
        lines.push(`可用 HTTP 代理：${detection.endpoint.host}:${detection.endpoint.port}（来源：${source}）`)
      } else {
        lines.push('没有找到可用的 HTTP 代理端口。')
      }
      const detail = formatDetection(detection, 0)
      if (detail.length > 0) lines.push('探测到的端口：', ...detail)
      const socks = detection.results.find((result) => result.kind === 'socks5' || result.kind === 'socks4')
      if (socks !== undefined && detection.endpoint === undefined) {
        lines.push(`提示：${socks.host}:${socks.port} 是 SOCKS 端口，DSH 只支持 HTTP 代理；`
          + '请在客户端里再开一个 HTTP / mixed 入站。')
      }
      if (!detection.scanned && config.scanListeningPorts !== true) {
        lines.push('提示：当前不扫描全部监听端口。若你的客户端改过端口，可在 profile 的 '
          + 'cordis.patch.yml 里设 `scanListeningPorts: true` 后重启。')
      }
      return lines.join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'proxy_auto',
    description:
      'Return routing control to the automatic TUN reconciler after a manual proxy_on or proxy_off. '
      + 'Clears the manual override so the plugin follows the TUN adapter again: stays direct while '
      + 'TUN routes traffic, and restores the proxy when TUN is off. Changes nothing else.',
    parameters: {},
    output: textOutput,
    async execute() {
      const previous = manualOverride
      manualOverride = undefined
      // Re-run one reconcile pass now so the visible state matches the automatic decision
      // immediately, instead of waiting for the next poll tick.
      await reconcileTun(true).catch(() => {})
      const tun = detectTun()
      const tunLabel = tun === undefined ? '未开启' : `开启（${tun.name} ${tun.address}）`
      const state = active === undefined ? '直连（未启用代理）' : `已启用代理 ${active.proxyUrl}`
      const was = previous === undefined
        ? '本来就是自动模式'
        : `已从手动${previous === 'on' ? '强制代理' : '强制直连'}恢复为自动`
      return `${was}。当前按 TUN 状态自动决策：TUN ${tunLabel}，${state}。`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'proxy_on',
    description:
      'Route this Harness instance\'s outbound requests through the local proxy, effective '
      + 'immediately for subsequent requests. The proxy port is detected automatically when the '
      + 'plugin was not configured with one. Fails without changing current routing when no usable '
      + 'proxy answers.',
    parameters: {},
    output: textOutput,
    async execute() {
      // A manual proxy_on outranks the auto-TUN reconciler from here on, including while TUN is up.
      // TUN and an app-layer proxy can coexist, and forcing the proxy is a legitimate way to pin
      // which path requests take, so this must not be silently refused or reverted on the next tick.
      manualOverride = 'on'
      const tun = config.autoTun ? detectTun() : undefined
      if (active !== undefined) {
        return `代理已经是启用状态：${active.proxyUrl}（已设为手动强制代理`
          + `${tun === undefined ? '' : `，不受 TUN 开启（${tun.name}）影响`}；`
          + '调 proxy_off 改为强制直连，调 proxy_auto 交还自动管理）'
      }
      const { endpoint, configuredProbe, detection } = await resolveEndpoint()
      if (disposed || manualOverride !== 'on') {
        return '操作已取消（状态已变更）。'
      }
      if (endpoint === undefined) {
        const lines = configuredProbe === undefined
          ? ['未启用：没有找到可用的本地 HTTP 代理端口，当前仍为直连。']
          : [`未启用：配置里指定的 ${config.host}:${config.port} ${describeProbe(configuredProbe)}，当前仍为直连。`]
        if (detection !== undefined) {
          const detail = formatDetection(detection, config.reportLimit)
          // An empty result list means nothing was even listening, which is the common case when the
          // client is not running. Printing a "results:" header with nothing under it says less than
          // one sentence stating that finding.
          if (detail.length > 0) lines.push('探测详情：', ...detail)
          else lines.push('探测范围：环境变量、Windows 系统代理、15 个常见客户端端口，均无响应。')
          const socks = detection.results.find((result) => result.kind === 'socks5' || result.kind === 'socks4')
          if (socks !== undefined) {
            lines.push(`${socks.host}:${socks.port} 是 SOCKS 端口，DSH 只支持 HTTP 代理；`
              + '请在代理客户端里启用 HTTP 或 mixed 入站。')
          }
        }
        if (configuredProbe !== undefined) {
          lines.push('想改端口：编辑 profile 的 cordis.patch.yml，把 port 改成实际端口；'
            + '删掉 port 一行则改为自动探测。调 proxy_detect 可查看本机实际可用的端口。')
        } else {
          lines.push('请先启动代理客户端，或调 proxy_detect 查看本机实际监听的端口。')
        }
        return lines.join('\n')
      }
      // The cached address is a hint, not a promise: the client may have been closed since load. A
      // dead port fails every request with ECONNREFUSED, which is the failure this plugin exists to
      // prevent, so the address is re-checked with one loopback connect before it is installed. This
      // is not a detection pass — it probes exactly one known port and never enumerates anything.
      if (!await probePort(endpoint.host, endpoint.port, config.probeTimeoutMs)) {
        return `未启用：探测到的 ${endpoint.host}:${endpoint.port} 现在没有响应，代理客户端可能已退出。`
          + '当前仍为直连。请先启动代理客户端再开启，或调 proxy_detect 查看当前可用端口。'
      }
      const proxyUrl = await withInstallLock(async () => {
        if (disposed || manualOverride !== 'on') return undefined
        if (active !== undefined) return active.proxyUrl
        return await installProxy(endpoint, 'on')
      })
      if (proxyUrl === undefined) {
        return '操作已取消（状态已变更）。'
      }
      resolvedBy = config.port !== undefined
        ? '配置指定'
        : `自动探测（${endpoint.source ?? '探测'}）`
      const origin = config.port !== undefined ? '配置指定' : `自动探测，来源：${endpoint.source ?? '探测'}`
      return `已启用代理：${proxyUrl}（${origin}）。从现在起本实例的请求走该代理，无需重启。`
        + `${tun === undefined ? '' : `已设为手动强制代理，TUN（${tun.name}）开启也保持启用；`}`
        + '调 proxy_auto 可交还自动管理。'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'proxy_off',
    description:
      'Stop routing this Harness instance\'s outbound requests through the proxy and return to '
      + 'direct connections, effective immediately for subsequent requests.',
    parameters: {},
    output: textOutput,
    async execute() {
      // Honour the user's explicit choice: keep the switch off even when TUN later disappears.
      manualOverride = 'off'
      if (active === undefined) {
        return '代理本来就是关闭状态，当前为直连。'
          + '（已设为手动强制直连，不受 TUN 状态影响；调 proxy_auto 交还自动管理，或调 proxy_on 强制启用代理。）'
      }
      release()
      return '已关闭代理，恢复直连，无需重启。'
        + '（已设为手动强制直连，TUN 关闭后也不会自动恢复代理；调 proxy_auto 交还自动管理。）'
    },
  }))

  // Discover the endpoint once, now that the tools exist, so the first `proxy_on` is a switch rather
  // than a switch plus a discovery. A failure here must not fail the plugin load: the user may simply
  // have started DSH before their proxy client, and `proxy_on` reports that case with a better message
  // than a mount error would, so the error is swallowed and left for the tools to surface.
  void resolveEndpoint().then(({ endpoint, detection }) => {
    if (endpoint === undefined) return
    effective = endpoint
    resolvedBy = config.port !== undefined ? '配置指定' : `自动探测（${endpoint.source ?? '探测'}）`
    void detection
  }).catch(() => {})

  // Start the auto-TUN watcher. The initial reconcile runs after endpoint discovery so a TUN that is
  // already up at load is reflected immediately; subsequent changes are caught by the local-only
  // poll. Both detection and reconciliation never touch the network, so a TUN toggle cannot hang DSH.
  if (config.autoTun) {
    // Every call must swallow its own rejection. An unhandled promise rejection terminates the
    // Node process by default, and this plugin runs inside the DSH host — a throw here would take
    // the whole Harness down with it, not just the proxy switch.
    void reconcileTun(true).catch(() => {})
    if (config.tunWatchMs > 0) {
      tunTimer = setInterval(() => { void reconcileTun().catch(() => {}) }, config.tunWatchMs)
      tunTimer.unref?.()
    }
  }
}
