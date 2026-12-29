import { forwardToAgentApi } from "@/lib/agent-api";

/** `POST /v1/databases` of create-db's HTTP API. The create-db worker answers. */
const forward = (request: Request) =>
  forwardToAgentApi(request, "/v1/databases");

export const dynamic = "force-dynamic";
export { forward as GET, forward as POST };
