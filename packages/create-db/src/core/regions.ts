import type { Region, RegionsResponse } from "../types.js";

/** Throws if the worker's health check fails or the worker can't be reached. */
export async function checkOnline(workerUrl: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${workerUrl}/health`);
  } catch {
    throw new Error("Cannot reach API server");
  }
  if (!res.ok) throw new Error("Cannot reach API server");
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
