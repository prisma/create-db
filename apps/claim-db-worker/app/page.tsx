import { HomeHero } from "@/components/HomeHero";
import { ClientRedirect } from "../components/ClientRedirect";

interface PageProps {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

export default async function HomePage({ searchParams }: PageProps) {
  const resolvedSearchParams = await searchParams;
  return (
    <div className="w-full">
      <ClientRedirect searchParams={resolvedSearchParams} />
      {/* The hero carries the whole page: copy, controls and the steps. */}
      <HomeHero />
    </div>
  );
}
