import dotenv from "dotenv";
import fs from "fs";
import path from "path";

export function readUserEnvFile(): Record<string, string> {
  const envPath = path.join(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) return {};

  const envContent = fs.readFileSync(envPath, "utf8");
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
 * @param envPath - Path to the env file
 * @returns The variables, or undefined when the file is missing or can't be read
 */
export function readEnvFile(envPath: string): Record<string, string> | undefined {
  try {
    return dotenv.parse(fs.readFileSync(envPath));
  } catch {
    return undefined;
  }
}
