export class GitHubAuthError extends Error {
  readonly status: number;
  constructor(status: number, path: string) {
    super(`GitHub token is invalid or expired (HTTP ${status} on ${path}). Update GITHUB_TOKEN and retry.`);
    this.status = status;
    this.name = "GitHubAuthError";
  }
}

export class GitHubApiError extends Error {
  readonly status: number;
  constructor(status: number, method: string, path: string, body: string) {
    super(`GitHub API ${method} ${path} failed: ${status} ${body}`);
    this.status = status;
    this.name = "GitHubApiError";
  }
}
