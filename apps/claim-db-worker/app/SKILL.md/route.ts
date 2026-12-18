import { agentGuide } from "@/lib/agent-guide";

export const dynamic = "force-static";

export function GET() {
  return agentGuide(`---
name: create-db
description: Create temporary Prisma Postgres databases without an account and recover claim links for existing projects.
---

# Use create-db with a coding agent`);
}
