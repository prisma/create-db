"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

interface ClientRedirectProps {
  searchParams: { [key: string]: string | string[] | undefined };
}

function firstValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export function ClientRedirect({ searchParams }: ClientRedirectProps) {
  const router = useRouter();

  useEffect(() => {
    const projectID = firstValue(searchParams.projectID);
    if (projectID && projectID !== "undefined") {
      const query = new URLSearchParams({
        projectID,
        utm_source: firstValue(searchParams.utm_source) || "unknown",
        utm_medium: firstValue(searchParams.utm_medium) || "unknown",
      });
      router.push(`/api/claim?${query}`);
    }
  }, [searchParams, router]);

  return null; // This component doesn't render anything
}
