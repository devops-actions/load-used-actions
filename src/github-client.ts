import { Octokit } from '@octokit/rest';
import { Repository, FileInfo } from './types';

/**
 * Create an authenticated Octokit client. Supports GITHUB_API_URL for GitHub Enterprise.
 */
export function createOctokit(pat: string): Octokit {
  const baseUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  return new Octokit({
    auth: pat,
    baseUrl,
  });
}

/**
 * Find all repositories in an org or user account.
 * Tries org endpoint first, falls back to user repos if 404.
 */
export async function findAllRepos(
  octokit: Octokit,
  orgName: string,
  includeArchived: boolean
): Promise<Repository[]> {
  let repos: Repository[];

  try {
    const orgRepos = await octokit.paginate(octokit.repos.listForOrg, {
      org: orgName,
      per_page: 100,
    });
    repos = orgRepos.map((r) => ({
      full_name: r.full_name,
      archived: r.archived ?? false,
    }));
  } catch (error: unknown) {
    const status = (error as { status?: number }).status;
    if (status === 404) {
      console.log(`Org [${orgName}] not found, trying user repos`);
      const userRepos = await octokit.paginate(octokit.repos.listForUser, {
        username: orgName,
        per_page: 100,
      });
      repos = userRepos.map((r) => ({
        full_name: r.full_name,
        archived: r.archived ?? false,
      }));
    } else {
      throw error;
    }
  }

  if (!includeArchived) {
    const archivedCount = repos.filter((r) => r.archived).length;
    repos = repos.filter((r) => !r.archived);
    console.log(`Filtered out [${archivedCount}] archived repositories`);
  }

  console.log(`Found [${repos.length}] repositories in [${orgName}]`);
  return repos;
}

/**
 * Get all files in a repository path (e.g., .github/workflows).
 */
export async function getAllFilesInPath(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string
): Promise<FileInfo[]> {
  try {
    const response = await octokit.repos.getContent({
      owner,
      repo,
      path,
    });

    if (!Array.isArray(response.data)) {
      return [];
    }

    return response.data.map((item) => ({
      name: item.name,
      download_url: item.download_url ?? null,
      path: item.path,
      type: item.type,
    }));
  } catch {
    return [];
  }
}

/**
 * Get info about a single file. Returns null on 404.
 */
export async function getFileInfo(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string
): Promise<FileInfo | null> {
  try {
    const response = await octokit.repos.getContent({
      owner,
      repo,
      path,
    });

    if (Array.isArray(response.data)) {
      return null;
    }

    return {
      name: response.data.name,
      download_url: response.data.download_url ?? null,
      path: response.data.path,
      type: response.data.type,
    };
  } catch {
    return null;
  }
}

/** Maximum number of git tree calls for one repository, only reached when its tree is truncated. */
export const MAX_TREE_CALLS_PER_REPO = 50;

/**
 * Find all directories in a repository that contain an action.yml or action.yaml file.
 * The repository root is returned as an empty string. Installed packages (node_modules) are skipped.
 *
 * This normally takes one call. GitHub truncates the tree of very large repositories; in that case
 * the directories are loaded one by one, starting with .github, up to MAX_TREE_CALLS_PER_REPO calls.
 */
export async function findActionDirectories(
  octokit: Octokit,
  owner: string,
  repo: string
): Promise<string[]> {
  const directories = new Set<string>();
  const queue = [{ sha: 'HEAD', path: '' }];
  let calls = 0;

  const loadTree = async (sha: string, parent: string, recursive: boolean) => {
    calls++;
    const { data } = await octokit.git.getTree({
      owner,
      repo,
      tree_sha: sha,
      // the API sees every value of `recursive` as true, so leave it out when it is not wanted
      ...(recursive ? { recursive: 'true' } : {}),
    });
    const entries = data.tree.map((entry) => ({
      ...entry,
      path: parent ? `${parent}/${entry.path}` : entry.path,
    }));
    for (const { type, path } of entries) {
      const parts = path.split('/');
      const fileName = parts.pop() ?? '';
      if (
        type === 'blob' &&
        (fileName === 'action.yml' || fileName === 'action.yaml') &&
        !parts.includes('node_modules')
      ) {
        directories.add(parts.join('/'));
      }
    }
    return { entries, truncated: data.truncated };
  };

  try {
    while (queue.length > 0) {
      // Splitting up a truncated directory takes two calls
      if (calls + 2 > MAX_TREE_CALLS_PER_REPO) {
        console.warn(
          `Repo [${owner}/${repo}] is too large to scan completely, some composite actions can be missing`
        );
        break;
      }

      const { sha, path } = queue.shift()!;
      if (!(await loadTree(sha, path, true)).truncated) continue;

      const { entries } = await loadTree(sha, path, false);
      for (const entry of entries) {
        if (entry.type !== 'tree' || entry.path.split('/').includes('node_modules')) continue;
        const directory = { sha: entry.sha, path: entry.path };
        if (entry.path === '.github') queue.unshift(directory);
        else queue.push(directory);
      }
    }
  } catch (error: unknown) {
    const status = (error as { status?: number }).status;
    // 404: no access or no content, 409: the repository is empty
    if (calls === 1 && (status === 404 || status === 409)) return [];

    console.warn(
      `Error loading the file tree of repo [${owner}/${repo}], some composite actions can be missing: ${error}`
    );
    // Still check the root of the repository
    directories.add('');
  }

  return [...directories];
}

/**
 * Download raw file content. Strips empty lines for YAML consistency.
 */
export async function getRawFile(url: string, pat: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      Authorization: `token ${pat}`,
      'User-Agent': 'load-used-actions',
    },
  });

  if (!response.ok) {
    console.warn(`Error loading file from url [${url.split('?')[0]}]`);
    return '';
  }

  const content = await response.text();

  // Remove empty lines (lines with only whitespace/tabs) to prevent YAML parsing issues
  const lines = content.split('\n');
  const filtered = lines.filter((line) => {
    const trimmed = line.replace(/\t/g, '').replace(/ /g, '');
    return trimmed.length > 0;
  });

  return filtered.join('\n');
}
