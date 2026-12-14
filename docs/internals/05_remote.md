# Remote environments

A **route** tells a client how to reach a server. A **session** determines what the client
can do there. A **peer link** lets one server act on another on behalf of an agent. Start with
[environment authentication](./04_environment-auth.md) for permissions and revocation.

## Choosing a route

The [Add Environment dialog](../../apps/web/src/components/settings/AddEnvironmentDialog.tsx)
offers **Remote link** for a backend host and pairing code. A desktop bridge can also offer
**SSH**. Availability depends on the client, the server's listening address and network policy.
The [Electron session policy](../../apps/desktop/src/security/electronLockdown.ts)
restricts the desktop workbench's network requests to loopback. A direct address that works in
a browser may therefore be unreachable from the desktop workbench.

- **Direct pairing.** Verify the destination before entering the pairing code from that
  environment. A loopback address names the machine running the client. A remote server
  listening only on its own loopback needs a route such as a tunnel.
- **Tailscale.** A reachable tailnet address can serve as the backend host. The server has an
  optional [Tailscale Serve integration](../../apps/server/src/server.ts). Pairing still applies.
- **SSH.** The [tunnel launcher](../../packages/ssh/src/tunnel.ts) connects to the selected host
  and can reuse an existing server or start one there. Cleanup checks launcher ownership before
  stopping a remote server. Losing a client connection alone tells you little about whether
  that server is still running.

A saved route can cause the client to contact that environment again on reconnect. To pause
connections, switch off the saved environment. See the [connection runtime](./09_connection-runtime.md)
for how removal differs from disconnection. For reporting instructions, see
[SECURITY.md](../../SECURITY.md).

## Identity is independent of the route

[Server environment initialization](../../apps/server/src/environment/ServerEnvironment.ts)
persists an environment ID across restarts. Multiple addresses can lead to the same environment.
Re-pairing an existing address updates that route. A different machine with a clone of the same
repository still has its own environment, grants and threads.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents use the
target's MCP endpoint. The receiving environment grants access and controls renewal and
revocation. Linking A to B allows requests in that direction. Adding an address for B to the
client's own catalog is a separate action.

- [Forwarding](../../apps/server/src/peer/PeerForwarding.ts) carries the caller's mode limits
  to the target, which applies them alongside the link's grant. Callers share a link session,
  so forwarded requests use caller-specific namespaces for idempotency keys.
- [Thread origin rules](../../apps/server/src/mcp/linkOrigin.ts) associate linked threads and
  derived work with their originating link. Below full access, a link can change only its own
  threads. Project changes, settings, scheduled tasks and further links have additional
  restrictions. Worktree requests remain subject to the
  [command approvals](./04_environment-auth.md#worktree-layout).
- [PeerThreadRelay](../../apps/server/src/peer/PeerThreadRelay.ts) forwards a read-only thread
  stream using the normal thread format. This service is for linked environments. The server
  disables cloud relay operations.

## Pairing from a browser

When the web client runs as a static site, its
[pairing parser](../../apps/web/src/hostedPairing.ts) reads the target host, a pairing code and
an optional label. Generated links put the code in the URL fragment. The parser also recognizes
older links with a code in the query. Use only a trusted client and keep the entire link private.
The browser still needs a route to the selected server.

## Desktop previews

The Electron preview can route a remote environment's loopback traffic through
[LoopbackTunnel](../../apps/desktop/src/preview/LoopbackTunnel.ts). The page keeps its
`localhost` origin. The preview session uses a fixed local SOCKS5 proxy, and the proxy connects
to the selected environment's preview tunnel with a media ticket. A forwarded port is a separate
local listener. Stop the forward when you finish using it.

The [preview tunnel tests](../../apps/desktop/src/preview/LoopbackTunnel.test.ts) cover
routing, access requests and port forwarding. A failure to reach a remote preview should be
investigated on the selected environment before trying an address on the local machine.
