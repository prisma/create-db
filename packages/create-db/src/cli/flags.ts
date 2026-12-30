import { z } from "zod";
import { RegionSchema } from "../types.js";
import {
  TTL_HELP_DESCRIPTION,
  buildTtlCliError,
  parseTtlToMilliseconds,
} from "../utils/ttl.js";

const TTL_MISSING_VALUE_SENTINEL = "__create_db_ttl_missing_value__";

const TtlFlag = z
  .preprocess(
    (value) => (value === true ? TTL_MISSING_VALUE_SENTINEL : value),
    z
      .string()
      .superRefine((value, ctx) => {
        if (value === TTL_MISSING_VALUE_SENTINEL) {
          ctx.addIssue({
            code: "custom",
            message: buildTtlCliError(
              "Could not create database: --ttl was provided without a value."
            ),
          });
          return;
        }

        if (parseTtlToMilliseconds(value) === null) {
          ctx.addIssue({
            code: "custom",
            message: buildTtlCliError(
              `Could not create database: --ttl value "${value}" is invalid.`
            ),
          });
        }
      })
      .transform((value) => parseTtlToMilliseconds(value)!)
  )
  .optional()
  .describe(TTL_HELP_DESCRIPTION)
  .meta({ alias: "t" });

/** `--no-telemetry`, for the commands that send analytics events. */
export const TelemetryFlag = z
  .boolean()
  .optional()
  .default(true)
  .describe("Send analytics events (on by default)")
  .meta({ negatable: true });

/**
 * Zod schema for CLI flags used by the `create` command.
 */
export const CreateFlags = z.object({
  region: RegionSchema.optional()
    .describe("AWS region for the database")
    .meta({ alias: "r" }),
  interactive: z
    .boolean()
    .optional()
    .default(false)
    .describe("Run in interactive mode to select a region")
    .meta({ alias: "i" }),
  json: z
    .boolean()
    .optional()
    .default(false)
    .describe("Output machine-readable JSON")
    .meta({ alias: "j" }),
  env: z
    .string()
    .optional()
    .describe("Write DATABASE_URL, DATABASE_URL_POOLED, CLAIM_URL and DATABASE_EXPIRES_AT to the specified .env file")
    .meta({ alias: "e" }),
  ttl: TtlFlag,
  copy: z
    .boolean()
    .optional()
    .default(false)
    .describe("Copy the connection string to your clipboard")
    .meta({ alias: "c" }),
  quiet: z
    .boolean()
    .optional()
    .default(false)
    .describe("Only output the connection string")
    .meta({ alias: "q" }),
  open: z
    .boolean()
    .optional()
    .default(false)
    .describe("Open the claim URL in your browser")
    .meta({ alias: "o" }),
  userAgent: z
    .string()
    .optional()
    .describe("Agent name/version for attribution (visible in the claim URL)")
    .meta({ alias: "u" }),
  wait: z
    .boolean()
    .optional()
    .default(true)
    .describe("Wait until the database accepts a connection before returning (on by default)")
    .meta({ negatable: true }),
  telemetry: TelemetryFlag,
  // Checked by the command: an error of the parser would print the key.
  idempotencyKey: z
    .string()
    .optional()
    .describe(
      "Random version 4 UUID, a password for the database: the same key gives the same database"
    ),
});

/** Inferred type from CreateFlags schema. */
export type CreateFlagsInput = z.infer<typeof CreateFlags>;

/**
 * Zod schema for CLI flags used by the `regions` command.
 */
export const RegionsFlags = z.object({
  json: z
    .boolean()
    .optional()
    .default(false)
    .describe("Output machine-readable JSON")
    .meta({ alias: "j" }),
});

/** Inferred type from RegionsFlags schema. */
export type RegionsFlagsInput = z.infer<typeof RegionsFlags>;

// GitHub issue to suppress the Alias in the help text: https://github.com/mmkal/trpc-cli/issues/154
