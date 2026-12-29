import { forwardToAgentApi } from "@/lib/agent-api";

/** The MCP server of create-db. The create-db worker answers, also for the wrong method. */
const forward = (request: Request) => forwardToAgentApi(request, "/mcp");

export const dynamic = "force-dynamic";
export { forward as GET, forward as POST, forward as DELETE };
