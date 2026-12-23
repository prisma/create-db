import z from "zod";

export const RegionSchema = z.enum([
  "ap-southeast-1",
  "ap-northeast-1",
  "eu-central-1",
  "eu-west-3",
  "us-east-1",
  "us-west-1",
]);

export type RegionId = z.infer<typeof RegionSchema>;

export interface UserLocation {
  country: string;
  continent: string;
  city: string;
  region: string;
  latitude: number;
  longitude: number;
}

export interface PartialUserLocation {
  latitude?: number | string;
  longitude?: number | string;
}

export interface RegionCoordinates {
  lat: number;
  lng: number;
}

export interface Region {
  id: string;
  name?: string;
  status: string;
}

export interface DatabaseResult {
  success: true;
  connectionString: string | null;
  /**
   * The pooled connection string, for the app at runtime. `connectionString`
   * is then the direct one, for migrations and Prisma Studio. Absent when the
   * service returns no pooled endpoint next to a direct one.
   */
  pooledConnectionString?: string;
  /**
   * Whether `connectionString` accepted a connection and answered a query
   * before the result was returned. `false`: it did not within the wait, or
   * the wait was stopped before it did, so try again in a few seconds. Absent
   * when the wait was skipped or the check could not be made.
   */
  ready?: boolean;
  /** The same for `pooledConnectionString`. Absent without one. */
  pooledReady?: boolean;
  claimUrl: string;
  /** When the database is deleted unless claimed: ISO 8601 UTC to the second, e.g. `2026-10-30T12:48:58Z`. */
  deletionDate: string;
  region: string;
  name: string;
  projectId: string;
  userAgent?: string;
}

export interface DatabaseError {
  success: false;
  error: string;
  message: string;
  raw?: string;
  details?: unknown;
  status?: number;
  rateLimitInfo?: {
    retryAfterMs: number;
    currentCount: number;
    maxRequests: number;
  };
}

export type CreateDatabaseResult = DatabaseResult | DatabaseError;

export function isDatabaseError(
  result: CreateDatabaseResult
): result is DatabaseError {
  return !result.success;
}

export function isDatabaseSuccess(
  result: CreateDatabaseResult
): result is DatabaseResult {
  return result.success;
}

export interface ApiResponseData {
  id?: string;
  database?: DatabaseRecord;
}

export interface ConnectionEndpoint {
  host: string;
  port: number;
  connectionString?: string;
}

export interface Connection {
  id: string;
  type: string;
  name: string;
  kind: "postgres" | "accelerate";
  endpoints: {
    direct?: ConnectionEndpoint;
    pooled?: ConnectionEndpoint;
    accelerate?: ConnectionEndpoint;
  };
  database: { id: string; name: string };
}

export interface DatabaseRecord {
  name?: string;
  region?: {
    id?: string;
  };
  connections?: Connection[];
  apiKeys?: ApiKey[];
}

export interface ApiKey {
  directConnection?: ConnectionDetails;
  ppgDirectConnection?: ConnectionDetails;
}

export interface ConnectionDetails {
  user?: string;
  pass?: string;
  host?: string;
  port?: number | string;
  database?: string;
}

export interface ApiResponse {
  data?: ApiResponseData;
  databases?: DatabaseRecord[];
  id?: string;
  /**
   * When the service deletes the database unless it is claimed, ISO 8601 UTC
   * such as `2026-10-30T12:48:58Z`. Absent from older services.
   */
  deletionDate?: string;
  error?: ApiErrorInfo;
}

export interface ApiErrorInfo {
  message?: string;
  status?: number;
}

export interface GeoLocationResponse {
  country_code: string;
  continent_code: string;
  city: string;
  region: string;
  latitude: number;
  longitude: number;
}

export interface RegionsApiResponse {
  data?: Region[];
}

export type RegionsResponse = Region[] | RegionsApiResponse;

export interface ProgrammaticCreateOptions {
  region?: RegionId;
  userAgent?: string;
  ttl?: string;
  /**
   * Wait until the database accepts a connection before resolving, for at
   * most 30 seconds. Default `true`. With `false` the result is returned as
   * soon as the database is created, without `ready`.
   */
  wait?: boolean;
  /**
   * Stops the wait when it aborts: `create()` then resolves at once with the
   * database it created, and `ready` (and `pooledReady`) is `false` for a
   * connection string that had not answered yet. It never cancels the create
   * request itself, so a database is never created without being returned.
   */
  signal?: AbortSignal;
}
