import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  resolveCompositeActions,
  getAllUsedActionsFromRepo,
  parseActionLink,
  MAX_COMPOSITE_NESTING_DEPTH,
} from '../../src/main';

// ─── helpers ────────────────────────────────────────────────────────────────

function createMockOctokit() {
  return {
    paginate: vi.fn(),
    repos: {
      listForOrg: vi.fn(),
      listForUser: vi.fn(),
      getContent: vi.fn(),
    },
  } as any;
}

/** Build a minimal composite-action YAML string. */
function compositeYaml(uses: string[]): string {
  const steps = uses
    .map((u) => `      - uses: ${u}`)
    .join('\n');
  return `name: test\nruns:\n  using: composite\n  steps:\n${steps}\n`;
}

/** Build a minimal node20-action YAML (non-composite). */
const node20Yaml = `name: node action\nruns:\n  using: node20\n  main: dist/index.js\n`;

// ─── mocks for github-client & actions-scanner ──────────────────────────────

vi.mock('../../src/github-client', () => ({
  getFileInfo: vi.fn(),
  getRawFile: vi.fn(),
  createOctokit: vi.fn(),
  findAllRepos: vi.fn(),
  getAllFilesInPath: vi.fn(),
  findActionDirectories: vi.fn(),
}));

import {
  findActionDirectories,
  getAllFilesInPath,
  getFileInfo,
  getRawFile,
} from '../../src/github-client';

const mockGetFileInfo = vi.mocked(getFileInfo);
const mockGetRawFile = vi.mocked(getRawFile);

/**
 * Serve a set of files, keyed by "owner/repo/path". Workflow files and action directories
 * are listed from the same set.
 */
function mockFiles(files: Record<string, string>) {
  const paths = Object.keys(files);
  const toFileInfo = (key: string) => ({
    name: key.split('/').pop()!,
    download_url: `https://raw.example.com/${key}?token=abc`,
    path: key.split('/').slice(2).join('/'),
    type: 'file',
  });

  mockGetFileInfo.mockImplementation(async (_octokit, owner, repo, path) => {
    const key = `${owner}/${repo}/${path}`;
    return key in files ? toFileInfo(key) : null;
  });
  mockGetRawFile.mockImplementation(
    async (url) => files[url.replace('https://raw.example.com/', '').split('?')[0]] ?? ''
  );
  vi.mocked(getAllFilesInPath).mockImplementation(async (_octokit, owner, repo, path) =>
    paths.filter((key) => key.startsWith(`${owner}/${repo}/${path}/`)).map(toFileInfo)
  );
  vi.mocked(findActionDirectories).mockImplementation(async (_octokit, owner, repo) =>
    paths
      .filter((key) => key.startsWith(`${owner}/${repo}/`) && /\/action\.ya?ml$/.test(key))
      .map((key) => key.split('/').slice(2, -1).join('/'))
  );
}

// ─── tests ──────────────────────────────────────────────────────────────────

describe('resolveCompositeActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns empty array when repo has no action.yml or action.yaml', async () => {
    mockGetFileInfo.mockResolvedValue(null);

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'repo', path: '' }]
    );

    expect(result).toHaveLength(0);
  });

  it('returns empty array for a non-composite action (node20)', async () => {
    mockGetFileInfo.mockResolvedValue({
      name: 'action.yml',
      download_url: 'https://example.com/action.yml',
      path: 'action.yml',
      type: 'file',
    });
    mockGetRawFile.mockResolvedValue(node20Yaml);

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'repo', path: '' }]
    );

    expect(result).toHaveLength(0);
  });

  it('returns direct actions from a composite action with no nested composites', async () => {
    mockGetFileInfo.mockResolvedValue({
      name: 'action.yml',
      download_url: 'https://example.com/action.yml',
      path: 'action.yml',
      type: 'file',
    });
    // Root composite uses actions/checkout@v4 (not a composite action itself)
    mockGetRawFile
      .mockResolvedValueOnce(compositeYaml(['actions/checkout@v4']))
      // actions/checkout@v4 is a node20 action, not composite
      .mockResolvedValueOnce(node20Yaml);

    // First call: root action.yml found; second call: actions/checkout action.yml found (node20)
    mockGetFileInfo
      .mockResolvedValueOnce({
        name: 'action.yml',
        download_url: 'https://example.com/action.yml',
        path: 'action.yml',
        type: 'file',
      })
      .mockResolvedValueOnce({
        name: 'action.yml',
        download_url: 'https://example.com/checkout/action.yml',
        path: 'action.yml',
        type: 'file',
      });

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'my-composite', path: '' }]
    );

    expect(result).toHaveLength(1);
    expect(result[0].actionLink).toBe('actions/checkout');
    expect(result[0].actionRef).toBe('v4');
    expect(result[0].repo).toBe('org/my-composite');
  });

  it('resolves nested composite actions transitively', async () => {
    // org/action-a -> org/action-b@v1 -> actions/checkout@v3
    //
    // action-a/action.yml  – composite, uses org/action-b@v1
    // action-b/action.yml  – composite, uses actions/checkout@v3
    // checkout/action.yml  – node20, no further nesting

    mockGetFileInfo
      // depth 0: org/action-a
      .mockResolvedValueOnce({ name: 'action.yml', download_url: 'url-a', path: 'action.yml', type: 'file' })
      // depth 1: org/action-b (reached from action-a's uses)
      .mockResolvedValueOnce({ name: 'action.yml', download_url: 'url-b', path: 'action.yml', type: 'file' })
      // depth 2: actions/checkout (reached from action-b's uses)
      .mockResolvedValueOnce({ name: 'action.yml', download_url: 'url-checkout', path: 'action.yml', type: 'file' });

    mockGetRawFile
      .mockResolvedValueOnce(compositeYaml(['org/action-b@v1']))   // action-a
      .mockResolvedValueOnce(compositeYaml(['actions/checkout@v3'])) // action-b
      .mockResolvedValueOnce(node20Yaml);                            // checkout (not composite)

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'action-a', path: '' }]
    );

    // Should include: org/action-b (from action-a) + actions/checkout (from action-b)
    expect(result).toHaveLength(2);
    const links = result.map((r) => r.actionLink);
    expect(links).toContain('org/action-b');
    expect(links).toContain('actions/checkout');
  });

  it('respects the visited set to prevent infinite loops', async () => {
    // action-a uses action-b, action-b uses action-a (cycle)
    // The cycle guard stops recursion but the action-a *reference* from action-b's
    // steps is still collected as an ActionReference (we stop recursing into it, not
    // stop recording it).
    mockGetFileInfo
      .mockResolvedValueOnce({ name: 'action.yml', download_url: 'url-a', path: 'action.yml', type: 'file' })
      .mockResolvedValueOnce({ name: 'action.yml', download_url: 'url-b', path: 'action.yml', type: 'file' });

    mockGetRawFile
      .mockResolvedValueOnce(compositeYaml(['org/action-b@v1']))  // action-a
      .mockResolvedValueOnce(compositeYaml(['org/action-a@v1'])); // action-b

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'action-a', path: '' }]
    );

    // action-b (from action-a) and action-a ref (from action-b) are both collected;
    // the cycle guard prevents a third fetch (no infinite loop).
    expect(result).toHaveLength(2);
    const links = result.map((r) => r.actionLink);
    expect(links).toContain('org/action-b');
    expect(links).toContain('org/action-a');
    // getRawFile called exactly twice (action-a and action-b), not a third time
    expect(mockGetRawFile).toHaveBeenCalledTimes(2);
  });

  it('stops when the depth exceeds MAX_COMPOSITE_NESTING_DEPTH', async () => {
    // chain/a0 -> chain/a1 -> chain/a2 -> ...
    const files: Record<string, string> = {};
    for (let i = 0; i <= MAX_COMPOSITE_NESTING_DEPTH + 3; i++) {
      files[`chain/a${i}/action.yml`] = compositeYaml([`chain/a${i + 1}@v1`]);
    }
    mockFiles(files);

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'chain', repo: 'a0', path: '' }]
    );

    // depth 0 up to and including the maximum depth
    expect(result).toHaveLength(MAX_COMPOSITE_NESTING_DEPTH + 1);
    expect(mockGetRawFile).toHaveBeenCalledTimes(MAX_COMPOSITE_NESTING_DEPTH + 1);
  });

  it('falls back to action.yaml when action.yml is not found', async () => {
    mockGetFileInfo
      // action.yml not found
      .mockResolvedValueOnce(null)
      // action.yaml found
      .mockResolvedValueOnce({ name: 'action.yaml', download_url: 'url-yaml', path: 'action.yaml', type: 'file' });

    mockGetRawFile.mockResolvedValue(compositeYaml(['actions/setup-node@v4']));
    // actions/setup-node has no composite action
    mockGetFileInfo
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'repo', path: '' }]
    );

    expect(result).toHaveLength(1);
    expect(result[0].actionLink).toBe('actions/setup-node');
    expect(result[0].workflowFileName).toBe('action.yaml');
  });

  it('skips docker:// references when recursing (no action.yml to follow)', async () => {
    mockGetFileInfo.mockResolvedValueOnce({
      name: 'action.yml',
      download_url: 'url',
      path: 'action.yml',
      type: 'file',
    });
    mockGetRawFile.mockResolvedValue(compositeYaml(['docker://node:18-alpine']));

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'repo', path: '' }]
    );

    // docker:// reference is collected as container-image but not recursed into
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('container-image');
    expect(result[0].actionLink).toBe('docker://node:18-alpine');
    // No further getFileInfo calls for the docker reference
    expect(mockGetFileInfo).toHaveBeenCalledTimes(1);
  });

  it('resolves the path of a nested reference instead of the repo root', async () => {
    mockFiles({
      'org/start/action.yml': compositeYaml(['org/toolbox/setup/node@v1']),
      'org/toolbox/action.yml': compositeYaml(['wrong/root-action@v1']),
      'org/toolbox/setup/node/action.yaml': compositeYaml(['actions/setup-node@v4']),
    });

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'start', path: '' }]
    );

    expect(result.map((r) => r.actionLink)).toEqual(['org/toolbox/setup/node', 'actions/setup-node']);
    expect(result[1].repo).toBe('org/toolbox');
    expect(result[1].workflowFileName).toBe('setup/node/action.yaml');
  });

  it('visits several actions in the same repo, and each of them only once', async () => {
    mockFiles({
      'org/start/action.yml': compositeYaml(['org/toolbox/a@v1', 'Org/Toolbox/b@v1', 'org/toolbox/a@v2']),
      'org/toolbox/a/action.yml': compositeYaml(['org/toolbox/b@v1']),
      // the test server is case sensitive, so serve the first casing that is asked for
      'Org/Toolbox/b/action.yml': compositeYaml(['org/toolbox/a@v1', 'actions/cache@v4']),
    });

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'start', path: '' }]
    );

    expect(result.map((r) => r.actionLink)).toEqual([
      'org/toolbox/a', 'Org/Toolbox/b', 'org/toolbox/a', // start
      'org/toolbox/b', // a
      'org/toolbox/a', 'actions/cache', // b
    ]);
    expect(mockGetRawFile).toHaveBeenCalledTimes(3);
  });

  it('does not lose nested actions of a start action that is also the end of a long chain', async () => {
    const files: Record<string, string> = {
      'org/repo/last/action.yml': compositeYaml(['org/deep@v1']),
      'org/deep/action.yml': compositeYaml(['actions/found@v1']),
    };
    for (let i = 0; i < MAX_COMPOSITE_NESTING_DEPTH; i++) {
      const next = i === MAX_COMPOSITE_NESTING_DEPTH - 1 ? 'last' : `a${i + 1}`;
      files[`org/repo/a${i}/action.yml`] = compositeYaml([`org/repo/${next}@v1`]);
    }
    mockFiles(files);

    const result = await resolveCompositeActions(createMockOctokit(), 'token', [
      { owner: 'org', repo: 'repo', path: 'a0' },
      { owner: 'org', repo: 'repo', path: 'last' },
    ]);

    expect(result.map((r) => r.actionLink)).toContain('actions/found');
    expect(result.filter((r) => r.actionLink === 'org/deep')).toHaveLength(1);
  });

  it('records local references without looking them up as a repository', async () => {
    mockFiles({ 'org/repo/action.yml': compositeYaml(['./.github/actions/setup']) });

    const result = await resolveCompositeActions(
      createMockOctokit(), 'token', [{ owner: 'org', repo: 'repo', path: '' }]
    );

    expect(result.map((r) => r.actionLink)).toEqual(['./.github/actions/setup']);
    expect(mockGetFileInfo).toHaveBeenCalledTimes(1);
  });
});

describe('parseActionLink', () => {
  it.each([
    ['actions/checkout', { owner: 'actions', repo: 'checkout', path: '' }],
    ['org/repo/a/b', { owner: 'org', repo: 'repo', path: 'a/b' }],
    ['org/repo/a/', { owner: 'org', repo: 'repo', path: 'a' }],
    ['./.github/actions/setup', null],
    ['../other', null],
    ['./', null],
    ['checkout', null],
  ])('parses %s', (link, expected) => {
    expect(parseActionLink(link)).toEqual(expected);
  });
});

describe('getAllUsedActionsFromRepo', () => {
  const workflow = (uses: string) =>
    `on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${uses}\n`;

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('loads .yml and .yaml workflow files and skips other files', async () => {
    mockFiles({
      'org/repo/.github/workflows/one.yml': workflow('actions/one@v1'),
      'org/repo/.github/workflows/two.yaml': workflow('actions/two@v2'),
      'org/repo/.github/workflows/actions.lock': workflow('actions/lock@v1'),
      'org/repo/.github/workflows/three.yaml.bak': workflow('actions/backup@v1'),
    });

    const result = await getAllUsedActionsFromRepo('org/repo', 'token', createMockOctokit());

    expect(result.map((r) => [r.actionLink, r.workflowFileName])).toEqual([
      ['actions/one', 'one.yml'],
      ['actions/two', 'two.yaml'],
    ]);
  });

  it('finds composite actions in the root and in subfolders', async () => {
    mockFiles({
      'org/repo/action.yml': compositeYaml(['actions/checkout@v4']),
      'org/repo/.github/actions/setup/action.yml': compositeYaml(['actions/setup-node@v4']),
      'org/repo/tools/lint/action.yaml': compositeYaml(['docker://alpine:3.18']),
    });

    const result = await getAllUsedActionsFromRepo('org/repo', 'token', createMockOctokit());

    expect(result.map((r) => [r.repo, r.workflowFileName, r.actionLink, r.type])).toEqual([
      ['org/repo', 'action.yml', 'actions/checkout', 'action'],
      ['org/repo', '.github/actions/setup/action.yml', 'actions/setup-node', 'action'],
      ['org/repo', 'tools/lint/action.yaml', 'docker://alpine:3.18', 'container-image'],
    ]);
  });

  it('downloads an action that is used by several repos only once with a shared cache', async () => {
    mockFiles({
      'org/one/action.yml': compositeYaml(['org/shared@v1']),
      'org/two/action.yml': compositeYaml(['org/shared@v1']),
      'org/shared/action.yml': compositeYaml(['actions/cache@v4']),
    });

    const cache = new Map();
    const one = await getAllUsedActionsFromRepo('org/one', 'token', createMockOctokit(), cache);
    const two = await getAllUsedActionsFromRepo('org/two', 'token', createMockOctokit(), cache);

    // the cache only saves downloads, both repos still report the nested action
    expect(one.map((r) => r.actionLink)).toEqual(['org/shared', 'actions/cache']);
    expect(two.map((r) => r.actionLink)).toEqual(['org/shared', 'actions/cache']);
    expect(mockGetRawFile).toHaveBeenCalledTimes(3);
  });
});

// ─── basic input validation tests (kept from original file) ─────────────────

describe('main - input defaults and validation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('should use GITHUB_REPOSITORY_OWNER when organization input is empty', async () => {
    const testEnv = 'test-org';
    const result = '' || testEnv || '';
    expect(result).toBe('test-org');
  });

  it('should use GITHUB_TOKEN when PAT input is empty', async () => {
    const testToken = 'ghp_test123';
    const result = '' || testToken || '';
    expect(result).toBe('ghp_test123');
  });

  it('should treat include-archived-repositories as true by default', () => {
    const includeArchivedInput = 'true';
    const includeArchived = includeArchivedInput !== 'false';
    expect(includeArchived).toBe(true);
  });

  it('should set includeArchived to false when input is "false"', () => {
    const includeArchivedInput = 'false';
    const includeArchived = includeArchivedInput !== 'false';
    expect(includeArchived).toBe(false);
  });

  it('should treat non-"false" values as truthy for includeArchived', () => {
    for (const value of ['true', 'True', 'yes', '1', '']) {
      const includeArchived = value !== 'false';
      expect(includeArchived).toBe(true);
    }
  });
});
