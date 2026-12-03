/** A project as the create-db worker returns it. */
export interface PrismaProject {
  id?: string;
  data?: {
    id: string;
    database: {
      id: string;
      connectionString: string;
      directConnection: {
        user: string;
        pass: string;
        host: string;
      };
    };
  };
  connectionString?: string;
  database_url?: string;
  [key: string]: unknown;
}

export type CreatedDatabase = {
  response: PrismaProject;
  connectionString?: string;
  projectId?: string;
  databaseId?: string;
  region: string;
  name: string;
};

/**
 * Creates a temporary database through the create-db worker, the same way
 * `npx create-db` does. It is deleted at the end of its lifetime unless it is
 * claimed first.
 */
export async function createTemporaryDatabase({
  region,
  utmSource,
}: {
  region: string;
  utmSource: string;
}): Promise<CreatedDatabase> {
  const createDbWorkerUrl =
    process.env.CREATE_DB_WORKER_URL || "https://create-db-temp.prisma.io";
  const name = new Date().toISOString();

  const prismaResponse = await fetch(`${createDbWorkerUrl}/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      region,
      name,
      utm_source: utmSource,
    }),
  });

  if (!prismaResponse.ok) {
    throw new Error(
      `Prisma API error: ${prismaResponse.status} ${prismaResponse.statusText}`
    );
  }

  const result = (await prismaResponse.json()) as PrismaProject;

  return {
    response: result,
    connectionString: result.connectionString || result.database_url,
    projectId: result.data?.id || result.id,
    databaseId: result.data?.database.id,
    region,
    name,
  };
}
