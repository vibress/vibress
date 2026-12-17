#!/usr/bin/env node
import path from "node:path";
import {
  cliInit,
  cliInitApplication,
  cliPackage,
  cliUpgradeApplication,
  cliValidate,
} from "./cli.js";

function parseFlags(args: readonly string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!token.startsWith("--")) {
      if (token === "-h") {
        flags.help = true;
      } else {
        positionals.push(token);
      }
      continue;
    }
    const key = token.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("-")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function readStringFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback?: string,
): string | undefined {
  const value = flags[key];
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return fallback;
}

export function runCli(argv: readonly string[] = process.argv.slice(2)): number {
  const { positionals, flags } = parseFlags(argv);
  const command = positionals[0];

  if (!command || flags.help === true) {
    process.stdout.write(
      [
        "Usage: vibress <command> [options]",
        "",
        "Commands:",
        "  upgrade --plan [--apply] [--to-abi <ver>] [--requires-migration] [--dir <path>]",
        "  init --id <id> --name <name> [--template <minimal|crm>] [--dir <path>]",
        "  validate [--manifest <path>]",
        "  package [--dir <path>]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const targetDir = path.resolve(readStringFlag(flags, "dir", process.cwd())!);

  if (command === "upgrade") {
    const apply = flags.apply === true && flags.plan !== true;
    const toAbi = readStringFlag(flags, "to-abi", "1.0")!;
    const requiresMigration = flags["requires-migration"] === true;
    const report = cliUpgradeApplication(targetDir, {
      toAbi,
      apply,
      requiresMigration,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  if (command === "init") {
    const id = readStringFlag(flags, "id");
    const name = readStringFlag(flags, "name");
    if (!id || !name) {
      throw new Error("vibress init requires --id <id> and --name <name>");
    }
    const template = readStringFlag(flags, "template");
    if (template === "minimal" || template === "crm") {
      const written = cliInitApplication(targetDir, template, id, name);
      process.stdout.write(`${JSON.stringify({ template, written }, null, 2)}\n`);
      return 0;
    }
    cliInit(targetDir, { id, name });
    process.stdout.write(`${JSON.stringify({ initialized: targetDir, id, name })}\n`);
    return 0;
  }

  if (command === "validate") {
    const manifestPath = path.resolve(
      readStringFlag(flags, "manifest", path.join(targetDir, "manifest.json"))!,
    );
    const result = cliValidate(manifestPath);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.valid ? 0 : 1;
  }

  if (command === "package") {
    const result = cliPackage(targetDir);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  throw new Error(`Unknown vibress CLI command: ${command}`);
}

const entryArg = process.argv[1] ?? "";
if (
  entryArg.endsWith("/bin.js") ||
  entryArg.endsWith("/bin.ts") ||
  entryArg.endsWith("\\bin.js") ||
  entryArg.endsWith("\\bin.ts") ||
  entryArg.endsWith("/vibress")
) {
  try {
    const code = runCli(process.argv.slice(2));
    process.exitCode = code;
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
