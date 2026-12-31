import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';
import {
  createOctokit,
  findActionDirectories,
  findAllRepos,
  getAllFilesInPath,
  getFileInfo,
  getRawFile,
} from './github-client';
import {
  getActionsFromWorkflow,
  getActionsFromCompositeAction,
  summarizeActionsUsed,
} from './actions-scanner';
import { ActionReference } from './types';
import { Octokit } from '@octokit/rest';

/** Maximum composite-action nesting depth (mirrors the GitHub Actions runner limit). */
export const MAX_COMPOSITE_NESTING_DEPTH = 9;

/** Location of an action: a repository plus the directory that holds the action file. */
export interface ActionLocation {
  owner: string;
  repo: string;
  /** Directory of the action inside the repository, empty for the repository root */
  path: string;
}

/** A downloaded action.yml / action.yaml file. */
interface ActionFile {
  /** Path of the file inside the repository, e.g. "action.yml" or ".github/actions/setup/action.yml" */
  path: string;
  content: string;
}

/**
 * Downloaded action files by location. Share one cache between repositories, so that an
 * action that is used by many composite actions is only loaded once per run.
 */
export type ActionFileCache = Map<string, ActionFile | null>;

/** Unique key for an action. GitHub ignores casing in owner and repo names, but not in paths. */
function getLocationKey(location: ActionLocation): string {
  return `${location.owner}/${location.repo}`.toLowerCase() + `/${location.path}`;
}

/**
 * Convert the link of a `uses` reference (owner/repo or owner/repo/path, without the ref)
 * to a location. Returns null for local references (./path): those point into the repository
 * that runs the workflow, and the actions in there are already found by scanning its files.
 */
export function parseActionLink(actionLink: string): ActionLocation | null {
  const [owner, repo, ...pathParts] = actionLink.split('/').filter((part) => part.length > 0);
  if (!owner || !repo || [owner, repo, ...pathParts].some((part) => part === '.' || part === '..')) {
    return null;
  }
  return { owner, repo, path: pathParts.join('/') };
}

async function loadActionFile(
  octokit: Octokit,
  pat: string,
  location: ActionLocation,
  cache: ActionFileCache
): Promise<ActionFile | null> {
  const key = getLocationKey(location);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  let actionFile: ActionFile | null = null;
  for (const fileName of ['action.yml', 'action.yaml']) {
    const filePath = location.path ? `${location.path}/${fileName}` : fileName;
    const fileInfo = await getFileInfo(octokit, location.owner, location.repo, filePath);
    if (fileInfo && fileInfo.download_url) {
      actionFile = { path: filePath, content: await getRawFile(fileInfo.download_url, pat) };
      break; // action.yml found, skip action.yaml
    }
  }

  cache.set(key, actionFile);
  return actionFile;
}

/**
 * Resolve all actions used by the given composite actions, following nested composite action
 * references up to MAX_COMPOSITE_NESTING_DEPTH levels deep.
 *
 * The actions are handled level by level. That way every action is visited once, at its lowest
 * possible depth, and an action that is both a starting point and a nested reference never
 * loses its own nested actions to the depth limit.
 *
 * @param octokit  Authenticated Octokit instance
 * @param pat      Personal access token for raw-file downloads
 * @param start    Actions to start with (depth 0)
 * @param cache    Action files that were already downloaded
 * @returns All ActionReference objects found in these actions and below
 */
export async function resolveCompositeActions(
  octokit: Octokit,
  pat: string,
  start: ActionLocation[],
  cache: ActionFileCache = new Map()
): Promise<ActionReference[]> {
  const allActions: ActionReference[] = [];
  const visited = new Set<string>();
  let currentLevel = start;

  for (let depth = 0; depth <= MAX_COMPOSITE_NESTING_DEPTH && currentLevel.length > 0; depth++) {
    const nextLevel: ActionLocation[] = [];

    for (const location of currentLevel) {
      const key = getLocationKey(location);
      if (visited.has(key)) continue;
      visited.add(key);

      const repo = `${location.owner}/${location.repo}`;
      try {
        const actionFile = await loadActionFile(octokit, pat, location, cache);
        if (!actionFile || actionFile.content.length === 0) continue;

        console.log(
          `Found [${actionFile.path}] in [${repo}], checking for composite action (depth=${depth})`
        );
        const directActions = getActionsFromCompositeAction(actionFile.content, actionFile.path, repo);
        allActions.push(...directActions);

        for (const action of directActions) {
          const nested = action.type === 'action' ? parseActionLink(action.actionLink) : null;
          if (nested) nextLevel.push(nested);
        }
      } catch (error) {
        console.warn(`Error handling the action in [${repo}/${location.path}]: ${error}`);
      }
    }

    currentLevel = nextLevel;
  }

  return allActions;
}

/** GitHub runs workflow files with the extension .yml as well as .yaml. */
function isWorkflowFile(downloadUrl: string): boolean {
  return /\.ya?ml$/.test(downloadUrl.split('?')[0]);
}

export async function getAllUsedActionsFromRepo(
  repo: string,
  pat: string,
  octokit: Octokit,
  cache: ActionFileCache = new Map()
): Promise<ActionReference[]> {
  const [owner, repoName] = repo.split('/');
  const actionsInRepo: ActionReference[] = [];

  // Get workflow files
  const workflowFiles = await getAllFilesInPath(octokit, owner, repoName, '.github/workflows');
  if (workflowFiles.length > 0) {
    console.log(`Found [${workflowFiles.length}] files in the workflows directory`);
    for (const workflowFile of workflowFiles) {
      try {
        if (workflowFile.download_url && isWorkflowFile(workflowFile.download_url)) {
          console.log(`Loading workflow file: [${workflowFile.name}]`);
          const workflow = await getRawFile(workflowFile.download_url, pat);
          const actions = getActionsFromWorkflow(workflow, workflowFile.name, repo);
          actionsInRepo.push(...actions);
        }
      } catch (error) {
        console.warn(`Error handling workflow file [${workflowFile.name}] in repo [${repo}]: ${error}`);
      }
    }
  }

  // Find the composite actions in the repo (root and subfolders) and resolve nested composite actions
  const actionDirectories = await findActionDirectories(octokit, owner, repoName);
  const compositeActions = await resolveCompositeActions(
    octokit,
    pat,
    actionDirectories.map((directory) => ({ owner, repo: repoName, path: directory })),
    cache
  );
  actionsInRepo.push(...compositeActions);

  return actionsInRepo;
}

export async function run(): Promise<void> {
  try {
    // Read inputs
    let organization = core.getInput('organization') || process.env.GITHUB_REPOSITORY_OWNER || '';
    let pat = core.getInput('PAT') || process.env.GITHUB_TOKEN || '';
    const includeArchivedInput = core.getInput('include-archived-repositories') || 'true';
    const includeArchived = includeArchivedInput !== 'false';

    if (!organization) {
      core.setFailed('No organization specified. Set the organization input or GITHUB_REPOSITORY_OWNER env var.');
      return;
    }

    if (!pat) {
      core.setFailed('No PAT specified. Set the PAT input or GITHUB_TOKEN env var.');
      return;
    }

    // Mask the token
    core.setSecret(pat);

    console.log(`Running with organization: [${organization}], includeArchived: [${includeArchived}]`);

    const octokit = createOctokit(pat);

    // Find all repos
    const repos = await findAllRepos(octokit, organization, includeArchived);

    // Get actions from all repos
    const allActions: ActionReference[] = [];
    const actionFileCache: ActionFileCache = new Map();
    for (const repo of repos) {
      if (repo.full_name && repo.full_name.length > 0) {
        console.log(`Loading actions from repo: [${repo.full_name}]`);
        const actionsUsed = await getAllUsedActionsFromRepo(
          repo.full_name,
          pat,
          octokit,
          actionFileCache
        );
        allActions.push(...actionsUsed);
      }
    }

    if (allActions.length > 0) {
      // Separate container images from actions/reusable workflows
      const containerImages = allActions.filter((a) => a.type === 'container-image');
      const actionsOnly = allActions.filter((a) => a.type !== 'container-image');

      const summarizedActions = summarizeActionsUsed(actionsOnly);
      console.log(
        `Found [${actionsOnly.length}] actions used in [${repos.length}] repos with [${summarizedActions.length} unique actions]`
      );

      // Determine output directory
      const workspace = process.env.GITHUB_WORKSPACE || process.cwd();

      // Write actions file
      const actionsFileName = 'used-actions.json';
      const actionsFilePath = path.join(workspace, actionsFileName);
      const actionsJson = JSON.stringify(summarizedActions, null, 2);
      fs.writeFileSync(actionsFilePath, actionsJson);
      console.log(`Stored the summarized usage info into file: [${actionsFileName}]`);

      core.setOutput('actions-file', actionsFileName);

      // Write container images file if any were found
      if (containerImages.length > 0) {
        const summarizedContainerImages = summarizeActionsUsed(containerImages);
        console.log(
          `Found [${containerImages.length}] container image references with [${summarizedContainerImages.length}] unique images`
        );

        const containerFileName = 'container-images.json';
        const containerFilePath = path.join(workspace, containerFileName);
        const containerJson = JSON.stringify(summarizedContainerImages, null, 2);
        fs.writeFileSync(containerFilePath, containerJson);
        console.log(`Stored the container images info into file: [${containerFileName}]`);

        core.setOutput('container-images-file', containerFileName);
      }
    } else {
      console.log('No actions found in any repositories.');
    }
  } catch (error) {
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed(String(error));
    }
  }
}

run();
