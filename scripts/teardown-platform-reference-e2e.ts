import {
  cleanupPlatformReferenceE2e,
  readE2eState,
  removeE2eState,
} from "./lib/platform-reference-e2e";

export default async function globalTeardown(): Promise<void> {
  const state = readE2eState();
  if (!state) return;

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(
      `[platform-reference-e2e] DATABASE_URL is required to clean up persisted E2E state for application "${state.applicationId}" (roles: ${state.runtimeRole}, ${state.readerRole}, ${state.verifierRole}). Re-run teardown with DATABASE_URL set.`,
    );
  }

  await cleanupPlatformReferenceE2e(databaseUrl, state);
  removeE2eState();
}
