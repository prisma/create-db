/**
 * Proves to the official MCP registry that we own create-db.prisma.io, so the
 * MCP server can be listed there. This is a public key. It stops being served
 * at the time below, and this file is removed once the server is listed.
 * https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/authentication.mdx
 */
const proof = "v=MCPv1; k=ed25519; p=f4gxzBzqHigFcrpHnvEmxS3K6cxal4dk6St43jdR71U=";
const servedUntil = Date.parse("2026-12-30T15:00:00Z");

export const dynamic = "force-dynamic";

export function GET() {
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
  return Date.now() < servedUntil
    ? new Response(`${proof}\n`, { headers })
    : new Response("Not Found", { status: 404, headers });
}
