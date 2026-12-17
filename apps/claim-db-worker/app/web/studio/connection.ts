/**
 * The connection string Studio opens, read from the `temp_db_info` cookie.
 *
 * Studio's backend (`/api/studio`) only connects to Prisma Postgres hosts
 * directly, so it needs the direct string (`postgresql://…@db.prisma.io`).
 * The cookie's `connectionString` is the Accelerate string
 * (`prisma+postgres://accelerate.prisma-data.net/…`), which the backend
 * refuses. Returns "" when the cookie has no direct string or can't be read.
 */
export function studioConnectionString(cookieValue: string): string {
  try {
    const dbInfo = JSON.parse(cookieValue) as {
      directConnectionString?: unknown;
    };
    return typeof dbInfo.directConnectionString === "string"
      ? dbInfo.directConnectionString
      : "";
  } catch {
    return "";
  }
}
