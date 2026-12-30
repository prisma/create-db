import dotenv from "dotenv";
import fs from "fs";
import path from "path";

/** Where `claim` looks for the connection string without `--env`. */
export const DEFAULT_ENV_FILES = [".env", ".env.local"];

/**
 * In the create-db comment of a file whose `DATABASE_EXPIRES_AT` can be out of
 * date. The command that checks it follows.
 */
export const DATE_CAN_CHANGE = "The date can change. To check it, run:";

/**
 * The variables of the .env file in the current folder. They only label the
 * create request, so a file that is missing or can't be read has none.
 */
export function readUserEnvFile(): Record<string, string> {
  let envContent: string;
  try {
    envContent = fs.readFileSync(path.join(process.cwd(), ".env"), "utf8");
  } catch {
    return {};
  }
  const envVars: Record<string, string> = {};

  for (const line of envContent.split("\n")) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) {
      const [key, ...valueParts] = trimmed.split("=");
      if (key && valueParts.length > 0) {
        const value = valueParts.join("=").replace(/^["']|["']$/g, "");
        envVars[key.trim()] = value.trim();
      }
    }
  }

  return envVars;
}

/**
 * Read the variables of an env file as dotenv does, so quotes, `export` and
 * inline comments are handled the way the app that loads the file sees them.
 * Only one read, as a pipe has its text only once.
 * @param envPath - Path to the env file
 * @returns The variables, and whether the create-db comment says that the
 *   deletion time can change. Undefined when the file is missing or can't be read
 */
export function readEnvFile(
  envPath: string
): { variables: Record<string, string>; dateCanChange: boolean } | undefined {
  try {
    const text = fs.readFileSync(envPath, "utf8");
    return { variables: dotenv.parse(text), dateCanChange: text.includes(DATE_CAN_CHANGE) };
  } catch {
    return undefined;
  }
}

/**
 * Whether a value given as a file name or an id is a URL: two characters of a
 * scheme before `://`, as a single one is a drive letter (`C://app/.env`), and no
 * file or folder with this name. A URL can be a connection string with a password.
 */
export function isUrl(value: string): boolean {
  return /[\w+.-]{2}:\/\//.test(value) && !fs.existsSync(value);
}

/** Said instead of a message that names the file, when {@link isUrl} is true for it. */
export const ENV_IS_A_FILE = "--env takes the name of a file, not a URL.";

/**
 * `--env` with this file and a space before it, for a command that someone is
 * told to run. Empty without a file. A name with other than plain characters is
 * quoted, so a shell takes it as it is, and one that starts with a dash gets
 * `./`, so it isn't taken for a flag.
 */
export function envFlag(envPath: string | undefined): string {
  if (!envPath) return "";
  const file = envPath.replace(/^-/, "./-");
  const isPlain = /^[\w./@:+-]+$/.test(file);
  return ` --env ${isPlain ? file : `'${file.replaceAll("'", "'\\''")}'`}`;
}

/** The same, but empty for `.env` too: every command reads that one first. */
export function envFlagUnlessDefault(envPath: string | undefined): string {
  // Not path.normalize(): it drops "link/.." from the path, where the file system
  // follows the link first.
  return envPath?.replace(/^(\.\/+)+/, "") === ".env" ? "" : envFlag(envPath);
}
