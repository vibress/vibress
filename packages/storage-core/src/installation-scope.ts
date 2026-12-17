/** Native CMS binds a standalone database to one installation. Shared service
 * deployments provide a stable operator identity, never a request parameter. */
export function storageInstallationId(): string {
  const id = process.env.VIBRESS_INSTALLATION_ID;
  if (id && /^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) return id;
  if (id !== undefined || process.env.VIBRESS_REQUIRE_INSTALLATION_ISOLATION === "1") {
    throw new Error("A valid storage installation identity is required");
  }
  return "standalone";
}
