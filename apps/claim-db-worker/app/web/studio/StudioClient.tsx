'use client';

import { useMemo } from "react";
import { Studio } from "@prisma/studio-core/ui";
import { createPostgresAdapter } from "@prisma/studio-core/data/postgres-core";
import { createStudioBFFClient } from "@prisma/studio-core/data/bff";
import "@prisma/studio-core/ui/index.css";

export default function StudioClient({ connectionString }: { connectionString: string }) {
  const adapter = useMemo(() => {
    const executor = createStudioBFFClient({
      url: "/api/studio",
      customHeaders: {
        "X-Connection-String": connectionString,
      },
    });

    return createPostgresAdapter({ executor });
  }, [connectionString]);

  return (
    <div className="w-full h-full overflow-hidden rounded-xl border border-(--studio-border) bg-white">
      <div className="w-full h-full">
        <Studio adapter={adapter} themeMode="light" />
      </div>
    </div>
  );
}
