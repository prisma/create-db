// Prisma project ids, such as `proj_...` or a bare cuid.
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/** Whether a value can be a project id. */
export function isProjectId(value: string): boolean {
  return PROJECT_ID_PATTERN.test(value);
}
