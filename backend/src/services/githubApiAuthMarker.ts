/**
 * Marks a fetcher that already resolves its own GitHub credentials.
 *
 * Keeping this marker separate avoids a circular dependency between the
 * central GitHub JSON helper and the installation-token fetch wrapper.
 */
export const INSTALLATION_GITHUB_FETCH: unique symbol = Symbol(
  "repolens.installationGitHubFetch",
);

type MarkedFetch = typeof fetch & {
  [INSTALLATION_GITHUB_FETCH]?: true;
};

export function markInstallationFetch(fetcher: typeof fetch): typeof fetch {
  (fetcher as MarkedFetch)[INSTALLATION_GITHUB_FETCH] = true;
  return fetcher;
}

export function isInstallationFetch(fetcher: typeof fetch): boolean {
  return (fetcher as MarkedFetch)[INSTALLATION_GITHUB_FETCH] === true;
}
