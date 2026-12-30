/** When the database is deleted, in the visitor's own time: "Sat, 2 Jan, 14:05". */
export function formatDeletionTime(time: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(time);
}
