/**
 * GitHub's page for a new fine-grained key, pre-filled through its documented
 * query parameters (docs.github.com, "Pre-filling fine-grained personal access
 * token details using URL parameters").
 *
 * The parameters can set the name, description, resource owner, expiry and
 * permissions. There is no parameter for repository access, so the owner still
 * picks "Only select repositories" and the repository by hand. Metadata: read
 * is always added by GitHub.
 */
export interface KeyTemplate {
  /** Shown in GitHub's key list. At most 40 characters. */
  name: string;
  description?: string;
  /** The user or organization owning the repository. */
  owner?: string;
  /** Days until it expires (1–366), or "none". */
  expiresIn?: number | "none";
  permissions: Record<string, "read" | "write">;
}

export const NEW_KEY_PAGE = "https://github.com/settings/personal-access-tokens/new";

export function keyTemplateUrl(t: KeyTemplate): string {
  const params = new URLSearchParams();
  params.set("name", t.name.slice(0, 40));
  if (t.description) params.set("description", t.description.slice(0, 1024));
  if (t.owner) params.set("target_name", t.owner);
  if (t.expiresIn !== undefined) {
    const days = t.expiresIn === "none" ? "none" : String(Math.min(366, Math.max(1, Math.round(t.expiresIn))));
    params.set("expires_in", days);
  }
  for (const [permission, level] of Object.entries(t.permissions)) params.set(permission, level);
  return `${NEW_KEY_PAGE}?${params.toString()}`;
}

/** The key a device needs to sync one vault repository. */
export function syncKeyUrl(owner: string, repo: string, device: string): string {
  return keyTemplateUrl({
    name: `Forge Vault Sync ${device}`.slice(0, 40),
    description: `Forge Vault Sync for ${owner}/${repo}. Under Repository access, choose Only select repositories and pick ${repo}.`,
    owner,
    expiresIn: 366,
    permissions: { contents: "write" },
  });
}
