import { agentGuide } from "@/lib/agent-guide";

export const dynamic = "force-static";

export function GET() {
  return agentGuide("# create-db: temporary Prisma Postgres");
}
