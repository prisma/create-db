import { forwardToAgentApi } from "@/lib/agent-api";

/** `GET /v1/regions` of create-db's HTTP API. The create-db worker answers. */
const forward = (request: Request) => forwardToAgentApi(request, "/v1/regions");

export const dynamic = "force-dynamic";
export { forward as GET };
