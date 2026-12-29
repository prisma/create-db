import { RegionSchema, type Region, type RegionId, type RegionsResponse } from "../types.js";

/** What the create service says about itself on `GET /health`. */
export interface ServiceHealth {
  /** It makes one database for all create requests with the same `Idempotency-Key`. */
  idempotencyKeys: boolean;
}

/** Throws if the worker's health check fails or the worker can't be reached. */
export async function checkOnline(workerUrl: string): Promise<ServiceHealth> {
  let res: Response;
  try {
    res = await fetch(`${workerUrl}/health`);
  } catch {
    throw new Error("Cannot reach API server");
  }
  if (!res.ok) throw new Error("Cannot reach API server");
  // An older service, or a body that can't be read, promises nothing.
  const body = (await res.json().catch(() => null)) as { idempotencyKeys?: unknown } | null;
  return { idempotencyKeys: body?.idempotencyKeys === true };
}

export async function getRegions(workerUrl: string): Promise<Region[]> {
  const res = await fetch(`${workerUrl}/regions`);

  if (!res.ok) {
    throw Object.assign(
      new Error(`Failed to fetch regions. Status: ${res.status} ${res.statusText}`),
      { status: res.status }
    );
  }

  const data = (await res.json()) as RegionsResponse;
  const regions: Region[] = Array.isArray(data) ? data : (data.data ?? []);
  return regions.filter((region) => region.status === "available");
}

/**
 * The region closest to this machine. The service picks it from where the
 * request comes from. Never throws: null when the service can't be reached
 * within 3 seconds, does not know the place, or names a region this version
 * does not know.
 */
export async function getClosestRegion(workerUrl: string): Promise<RegionId | null> {
  try {
    const res = await fetch(`${workerUrl}/regions/closest`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    const { region } = (await res.json()) as { region?: unknown };
    return RegionSchema.safeParse(region).data ?? null;
  } catch {
    return null;
  }
}

export async function validateRegion(
  region: string,
  workerUrl: string
): Promise<string> {
  const regions = await getRegions(workerUrl);
  const regionIds = regions.map((r) => r.id);

  if (!regionIds.includes(region)) {
    throw new Error(
      `Invalid region: ${region}. Available regions: ${regionIds.join(", ")}`
    );
  }

  return region;
}
