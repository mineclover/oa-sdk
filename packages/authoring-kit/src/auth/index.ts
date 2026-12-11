/**
 * Full `@oa-sdk/authoring-kit/auth` entrypoint:
 *   - Edge-safe Core Engine, Signed Capability Tokens (`oa1.*`), MCP Auth Guard, Composable Gateway
 *   - Node Filesystem ACL Facade + HTTP Handler
 *   - Node CLI Subprocess Auth Guard, Policy File Loader, Env Engine Builder + HTTP Handler
 *   - Node HTTP Server Host for `createAuthGateway`
 */
export * from './edge.js'
export * from './filesystem.js'
export * from './cli.js'
export * from './gateway-node.js'
