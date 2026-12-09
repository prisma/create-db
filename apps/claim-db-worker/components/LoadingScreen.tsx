import { LoadingMark } from "@/components/brand/Brand";

// The /web workspace's loading panel: the same off-white Console panel the
// tabs render in, with the mark's label in the workspace's grey and size
// (colours from app/web/studio-theme.ts, so it only appears inside the
// workspace).
export default function LoadingScreen({
  label = "Setting up your temporary database...",
}: {
  label?: string;
}) {
  return (
    <div className="flex h-full min-h-[inherit] w-full flex-1 flex-col items-center justify-center rounded-xl border border-(--studio-border) bg-(--studio-panel) p-4 shadow-[0_1px_2px_rgba(0,0,0,0.05)] [&_p]:text-sm [&_p]:text-(--studio-muted-fg)">
      <LoadingMark label={label} />
    </div>
  );
}
