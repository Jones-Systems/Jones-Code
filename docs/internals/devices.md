# Devices

The environment server owns simulators and emulators the way it owns
terminals: discovery, lifecycle, and agent access remain environment-owned.
Clients use the environment proxy by default; a configured desktop can take
a separately authenticated direct media path to an SSH device host. This is what makes the
Device panel work over Tailscale and T3 Connect, including when an SSH host runs the devices.

## Two external tools, one seam

[expo-device-hub](../../apps/server/src/device/LocalDeviceHost.ts) streams and
[agent-device](../../apps/server/src/device/AgentDeviceShim.ts) drives. Each is
npm-installed at a pinned version into the T3 home after its matching Device
panel consent step. Manual setup installs and starts only expo-device-hub;
agent-device remains absent and stopped until agent access is granted. Both run
with the server's Node; `npx` would make the first `device_open` after a reboot
depend on the registry. The hub is a supervised child rather than an imported
middleware because serve-sim loads private CoreSimulator frameworks through a
native addon, and a crash there must not take the server down.

Everything platform-specific sits behind
[`DeviceHost`](../../apps/server/src/device/DeviceHost.ts). The service lists,
boots, and shuts down devices through the host's device operations, and the
proxy and the MCP tools only see a hub origin and an agent-device endpoint.
Hosts that run expo-device-hub share one hub-backed implementation of those
operations, so a host whose devices live elsewhere only replaces them.
SSH hosts forward both endpoints to server loopback. Every proxied request
also carries the host id; device ids alone are not unique across hosts.

## Expo hosts run billed sessions

An [Expo host](../../apps/server/src/device/EasDeviceHost.ts) has no machine:
each opened device is an Expo Simulators session that bills the Expo account
until it stops. Every session is created with the host's run and idle limits,
the host refuses to start past its session limit, and closing the host stops
its sessions. Sessions it starts are recorded under the state directory and
stopped by the next server if this one dies; sessions other tools started on
the same account are never touched.

Each session brings its own preview host (serve-sim, or serve-emu for Android)
and agent-device daemon, with their own tokens. The proxy asks the host to
route each request (`DeviceHostReady.upstream`) and adds the session token server-side, so
clients never hold it. Agent config files are written per device
(`DeviceOperations.agentEndpoint`), which is why `device_open` opens the
device before targeting it. Device settings and tools run `simctl` or `adb` on
the device's machine, which Expo does not expose, so they are unavailable there.

## Simlock hosts lease through the agent-device front

A [Simlock host](../../apps/server/src/device/SimlockDeviceHost.ts) (alpha) opens a
device by running T3's own agent-device CLI against the gateway's agent-device
front (`connect proxy`, then `open`), not with Simlock's lease HTTP API:
agent-device cannot adopt a lease it did not allocate. The lease is bound to
that one agent-device session and to the directory `open` ran in, so
`agentEndpoint` hands every thread the same session, a `stateDir` holding its
connection record, and no `--udid`/`--serial` (the gateway refuses selectors).
Installs work only from that directory; `device_open` names it.

Simlock serves a lease's screen and input to its holder in serve-sim's formats
on both platforms: AVCC envelopes at `/v1/leases/<id>/stream` and serve-sim's
input messages at `/v1/leases/<id>/input`, both with the agent token. Clients
therefore treat a Simlock Android lease like iOS (`serveSimOnly` in the stream
client), and `upstream` maps serve-sim's `stream.avcc` and `helper/ws` paths to
those routes. Simlock has no MJPEG, screenshot, or host command routes, so the
panel offers only input there.
Leases are renewed while tracked and released at the host's age limit; one a
crashed server left behind ends on its own one TTL later, so there is no ledger.
A release that neither agent-device nor the gateway confirms keeps the lease: it
stops renewing, stays listed with its sessions, counts against the limit, and is
retried every two minutes. A 404 or 410 confirms the end. The gateway does not
tell T3 the TTL, so a lease unrenewed for an hour is taken to have expired.

## Each server's hub has its own serve-sim folder

Two servers can run hubs on one Mac, such as a local app and another server's SSH device host.
serve-sim keeps its device records in one shared temp folder by default, and a hub that lists
devices stops every hub recorded there for a simulator that has shut down. Both hosts therefore
start the hub with [two settings that go together](../../apps/server/src/jones/device/serveSimIsolation.ts):

- `SERVE_SIM_STATE_DIR` gives each hub a private folder.
- `clipboard: "unmanaged"` turns off the clipboard reader serve-sim injects into every app.
  Its simulator-wide settings name that folder, so hubs with separate folders would remove each
  other's injection. T3 does not use the reader, and pasting into a simulator does not need it.

On a Mac the [hub preload](../../apps/server/src/jones/device/simulatorSession.raw.mjs)
adapts the bundled serve-sim session in memory. Check its call sites when updating
expo-device-hub from 0.26.1. Existing hubs keep their previous behavior until replaced.
Two updated hubs running as the same Mac user coordinate by simulator UDID in
`~/.t3/device/simulators`:

- A SQLite writer lock covers one touch or pinch from begin through end, including
  disconnect cleanup. A competing gesture waits up to about 200 ms, then the hub
  drops it. The OS releases the lock if the hub exits. Other input tools run independently.
- Foldable viewers share the saved hinge pose. On a change, serve-sim checks the
  saved angle against the simulator and broadcasts the new configuration.

An SSH hub started with only iOS enabled checks for newly available Android tools on
the next readiness request. Once available, the host starts a dual-platform hub and
replaces the forward and any direct gateway together.

## Simulators start in the Mac's build queue

Starting a simulator launches hundreds of processes, so on a Mac with
[`build-gate`](https://github.com/Jones-Systems/host-tooling/blob/main/docs/build-gate.md) a start
waits in the same line as compiles. The
[script that does this](../../apps/server/src/jones/device/simulatorBootQueue.raw.cjs) runs on the
machine that owns the simulator. The gate alone decides when there is room; without it, or with it
off, the hub boots as usual.

- serve-sim's stream start boots a simulator that is off, outside the queue. The server attaches
  only once the simulator reports Booted.
- The wait is short because MCP clients give up after 3 minutes. Without room, `device_open` answers
  `DeviceBootWaitingError`, which says that nothing was started.
- Nobody signals the script when an SSH client disconnects or the server dies. It writes a line each
  second and leaves the queue when that fails.

## The hub is never exposed

serve-sim has a shell-exec route whose token is readable from its own
unauthenticated `/api`, and serve-emu's action routes have no auth at all. The
hub binds loopback. The default route is the
[proxy](../../apps/server/src/device/DeviceHubProxy.ts), which allowlists the
stream, config, and screenshot routes and authenticates every request as an
environment session. `<img>` and `WebSocket` cannot carry headers, so the proxy
authenticates like the `/ws` upgrade: cookie, or a short-lived `wsTicket` that
bearer and DPoP clients mint over authenticated HTTP. The ticket is stripped
before the request reaches the hub.

Stream responses carry `Cache-Control: no-transform`; the compression
middleware would otherwise buffer an MJPEG body that never ends. Browsers paint an
MJPEG part only once the next part begins and the hub writes one only when the
screen changes, so the proxy
[re-sends the last part](../../apps/server/src/device/mjpegStillFrame.ts) after a
short quiet period. In browser dev, the Vite proxy must forward WebSocket
upgrades for `/api`, not only `/ws`.

## Device settings never go through the hub

serve-sim's preview drives its Tools panel by sending shell commands over that
same exec channel. Proxying it, even allowlisted, would hand any environment
session arbitrary command execution on the host, so T3 does not. The
[`device.action`](../../apps/server/src/device/DeviceActions.ts) RPC runs the
underlying `simctl`, `adb`, and serve-sim helper binaries itself through
`DeviceHostReady.run`, one typed action per control, and returns the settings
it reads back. The proxy allowlist grows only with read routes (accessibility
tree, foreground app, event log) and refuses non-GET methods everywhere except
screenshot capture and stream tuning.

## Agents drive through the CLI

The `device_*` toolkit is deliberately four tools: list, open, screenshot, and
close. Driving happens through the `agent-device` CLI, which has the semantic
snapshot model agents need and stays current with its own releases. T3 prepends
a shim directory to the provider's PATH. The CLI installs on the environment
server even when that server cannot run simulators. Hosts start on demand.

That environment is fixed when the provider subprocess spawns, so
[`prepareMcpSession`](../../apps/server/src/orchestration-v2/ProviderSessionManager.ts)
starts agent-device only when device support and agent access have both been
enabled, the session has the `device` capability, and the machine can run at
least one platform. Starting it later from `device_open` would leave the
already-running agent without the CLI.

How to drive a device is returned from `device_open`, not kept in an
always-loaded prompt or skill: it costs nothing in threads that never open a
device and cannot drift from the pinned CLI version. `device_open` returns a
launcher bound to its agent-device session, so agents need no target flags.
The launcher leaves out the flags a command refuses (`cdp` talks to Metro, not
to the device), refuses the commands that would replace T3's connection, and
checks that connection first: agent-device reports a sandboxed shell and a
dropped tunnel alike as an unreachable daemon, so the launcher names which one it
is. Ending a session (`device_close`, the Device panel, a shutdown) also closes
its agent-device session, which quits the app that session opened and releases the CLI's claim on the device.

Agents choose between these tools and ssh before they open anything, so
sessions that hold `device` get a short block from
[`orchestrationInstructions.ts`](../../packages/provider-core/src/server/orchestrationInstructions.ts)
through their adapter's instruction channel. It points simulator and emulator UI
work on local and SSH hosts at the tools; `simctl`, `adb` and ssh stay
available for what the tools do not cover. Pi and Muse do not send it yet.
Claude's native subagents never see the session's system prompt, so a
`SubagentStart` hook passes them the block, where the runtime runs hooks and the
subagent's context is not isolated.

## The viewer decodes both vendored protocols

The hub vendors two streaming servers with different wire formats. iOS video is
an HTTP body of AVCC envelopes decoded with WebCodecs, with input on a separate
binary WebSocket; Android multiplexes SEMU-framed H.264 and JSON gestures over
one WebSocket. [`DeviceStreamView.tsx`](../../apps/web/src/components/device/DeviceStreamView.tsx)
speaks both so one panel covers both platforms.

WebCodecs is secure-context only, so the viewer probes `isConfigSupported` and falls back to
MJPEG on iOS when decoding is unavailable. Android's SEMU socket has no MJPEG;
there the panel reports that it cannot decode.

When a viewer's decoder falls behind, it keeps the last frame and the direct media
route while requesting a fresh keyframe, at most once a second. AVCC reopens the
video stream. SEMU requests a video reset over its existing input and video socket.
Network failures keep the one-second retry. Drag moves are sent at most once per 60 Hz
frame and wait while the input socket is backed up; begin, end and the last position
before an end are always sent in order.

Pasting into an iOS simulator sends serve-sim's paste message on the input socket. The hub
writes the simulator's clipboard and presses Cmd+V inside its ordered input queue, so typing
around a paste keeps its order, and the paste needs the socket's operate scope and device
binding on both routes. The hub's `/api/pasteboard` HTTP route stays off both allowlists: its
`POST` reads the clipboard. The client bounds the message below the direct gateway's 1 MiB
limit, never repeats a paste on a new socket, and shows a message when the hub refuses it or
does not answer.

**Video size** changes serve-sim's `maxDimension` for one simulator on one hub. The hub saves
each successful choice in its private folder and restores it before starting the next capture.
While Tools is open, it reads the setting every three seconds and ignores reads overtaken by a
local change. The hub's `stream-settings` route also sets frame
rate, quality and bitrate, so the proxy and the direct gateway each rebuild the body from two
accepted sizes, and only for `PATCH` with operate scope. Direct admission sees no body, which is
why the gateway checks it too. Reading the setting needs only read scope. Touches are normalized
to the picture, so the encoded size does not move them.

**Show stream diagnostics** in the Tools panel overlays frame rates, frame gaps, drops and
reconnects, counted in memory by this browser only. Reasons are fixed names rather than error
text, which can carry a credentialed URL. WebRTC and MJPEG values the browser does not report
show as not available.

serve-sim can also be locked to WebRTC, as on Expo Simulators, and then refuses
AVCC with a 409 naming the transport. The viewer still asks for AVCC first, so
hubs that serve it pay nothing, and switches on that 409, or when its MJPEG
image fails in a browser that has `RTCPeerConnection`. Offers are not trickled:
serve-sim takes one offer with every candidate. The video element only feeds
the same canvas sink, so the panel and the mobile WebView keep one surface.
Android asks serve-emu's `/api` before opening its video socket and streams
WebRTC when it is advertised (Expo Simulators), keeping a separate `video=0`
socket for input so input can reconnect without restarting video.
