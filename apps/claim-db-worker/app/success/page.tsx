import { cookies } from "next/headers";
import { Suspense } from "react";
import { SuccessContent } from "./SuccessContent";

export default async function SuccessPage() {
  const confirmation = (await cookies()).get("claim-result")?.value;
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <SuccessContent confirmation={confirmation} />
    </Suspense>
  );
}
