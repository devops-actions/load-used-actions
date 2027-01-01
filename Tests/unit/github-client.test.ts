import { describe, it, expect, vi, beforeEach } from 'vitest';
import { findActionDirectories, findAllRepos, MAX_TREE_CALLS_PER_REPO } from '../../src/github-client';

// Helper to create a mock Octokit instance
function createMockOctokit(overrides: Record<string, unknown> = {}) {
  return {
    paginate: vi.fn(),
    repos: {
      listForOrg: vi.fn(),
      listForUser: vi.fn(),
      getContent: vi.fn(),
    },
    ...overrides,
  } as any;
}

describe('findAllRepos', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('should return repos from org endpoint on success', async () => {
    const mockOctokit = createMockOctokit();
    mockOctokit.paginate.mockResolvedValue([
      { full_name: 'org/repo1', archived: false },
      { full_name: 'org/repo2', archived: true },
    ]);

    const result = await findAllRepos(mockOctokit, 'org', true);

    expect(result).toHaveLength(2);
    expect(result[0].full_name).toBe('org/repo1');
    expect(result[1].full_name).toBe('org/repo2');
    expect(mockOctokit.paginate).toHaveBeenCalledWith(
      mockOctokit.repos.listForOrg,
      expect.objectContaining({ org: 'org' })
    );
  });

  it('should fall back to user repos on 404', async () => {
    const mockOctokit = createMockOctokit();
    mockOctokit.paginate
      .mockRejectedValueOnce({ status: 404 })
      .mockResolvedValueOnce([{ full_name: 'user/repo1', archived: false }]);

    const result = await findAllRepos(mockOctokit, 'myuser', true);

    expect(result).toHaveLength(1);
    expect(result[0].full_name).toBe('user/repo1');
    expect(mockOctokit.paginate).toHaveBeenCalledTimes(2);
  });

  it('should filter archived repos when includeArchived is false', async () => {
    const mockOctokit = createMockOctokit();
    mockOctokit.paginate.mockResolvedValue([
      { full_name: 'org/active', archived: false },
      { full_name: 'org/archived', archived: true },
      { full_name: 'org/also-active', archived: false },
    ]);

    const result = await findAllRepos(mockOctokit, 'org', false);

    expect(result).toHaveLength(2);
    expect(result.every((r) => !r.archived)).toBe(true);
  });

  it('should rethrow non-404 errors', async () => {
    const mockOctokit = createMockOctokit();
    mockOctokit.paginate.mockRejectedValue({ status: 500, message: 'Server Error' });

    await expect(findAllRepos(mockOctokit, 'org', true)).rejects.toEqual(
      expect.objectContaining({ status: 500 })
    );
  });
});

describe('getRawFile', () => {
  it('should strip empty lines from content', async () => {
    // We test the stripping logic inline since getRawFile uses fetch
    const content = `name: test\n\n\njobs:\n  build:\n    runs-on: ubuntu-latest\n`;
    const lines = content.split('\n');
    const filtered = lines.filter((line) => {
      const trimmed = line.replace(/\t/g, '').replace(/ /g, '');
      return trimmed.length > 0;
    });
    const result = filtered.join('\n');

    expect(result).not.toContain('\n\n');
    expect(result).toContain('name: test');
    expect(result).toContain('jobs:');
  });
});

describe('findActionDirectories', () => {
  type Entry = { path: string; type: string; sha: string };
  const blob = (path: string): Entry => ({ path, type: 'blob', sha: `sha-${path}` });
  const tree = (path: string): Entry => ({ path, type: 'tree', sha: `sha-${path}` });

  /** Mock getTree with a response per "sha" (one level) or "sha:recursive". */
  function mockTrees(trees: Record<string, { entries: Entry[]; truncated?: boolean }>) {
    const getTree = vi.fn(async (args: { tree_sha: string; recursive?: string }) => {
      const response = trees[args.tree_sha + (args.recursive ? ':recursive' : '')];
      return { data: { tree: response.entries, truncated: response.truncated ?? false } };
    });
    return { octokit: createMockOctokit({ git: { getTree } }), getTree };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('finds all action files with one call', async () => {
    const { octokit, getTree } = mockTrees({
      'HEAD:recursive': {
        entries: [
          blob('action.yml'),
          blob('action.yaml'),
          tree('.github/actions/setup'),
          blob('.github/actions/setup/action.yml'),
          blob('tools/lint/action.yaml'),
          blob('docs/my-action.yml'),
          blob('docs/action.yml.md'),
          tree('odd/action.yml'),
          blob('node_modules/pkg/action.yml'),
        ],
      },
    });

    expect(await findActionDirectories(octokit, 'org', 'repo')).toEqual([
      '',
      '.github/actions/setup',
      'tools/lint',
    ]);
    expect(getTree).toHaveBeenCalledTimes(1);
  });

  it('loads the directories one by one when the tree is truncated, .github first', async () => {
    const { octokit, getTree } = mockTrees({
      'HEAD:recursive': { entries: [blob('action.yml')], truncated: true },
      HEAD: { entries: [blob('action.yml'), tree('src'), tree('node_modules'), tree('.github')] },
      'sha-.github:recursive': { entries: [blob('actions/setup/action.yml')] },
      'sha-src:recursive': { entries: [], truncated: true },
      'sha-src': { entries: [tree('deep')] },
      'sha-deep:recursive': { entries: [blob('action.yaml')] },
    });

    expect(await findActionDirectories(octokit, 'org', 'repo')).toEqual([
      '',
      '.github/actions/setup',
      'src/deep',
    ]);
    expect(getTree.mock.calls.map(([args]) => args.tree_sha)).toEqual([
      'HEAD', 'HEAD', 'sha-.github', 'sha-src', 'sha-src', 'sha-deep',
    ]);
  });

  it('stops at the maximum number of calls and warns about it', async () => {
    const getTree = vi.fn(async (args: { recursive?: string }) => ({
      data: {
        tree: args.recursive ? [] : [tree('a'), tree('b')],
        truncated: true,
      },
    }));

    await findActionDirectories(createMockOctokit({ git: { getTree } }), 'org', 'repo');

    expect(getTree.mock.calls.length).toBeLessThanOrEqual(MAX_TREE_CALLS_PER_REPO);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('too large'));
  });

  it.each([404, 409])('returns nothing for a repo without content (%i)', async (status) => {
    const getTree = vi.fn().mockRejectedValue({ status });

    expect(await findActionDirectories(createMockOctokit({ git: { getTree } }), 'org', 'repo')).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('falls back to the repo root when the tree cannot be loaded', async () => {
    const getTree = vi.fn().mockRejectedValue({ status: 502 });

    expect(await findActionDirectories(createMockOctokit({ git: { getTree } }), 'org', 'repo')).toEqual(['']);
    expect(console.warn).toHaveBeenCalled();
  });
});
