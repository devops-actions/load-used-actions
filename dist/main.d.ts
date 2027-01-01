import { ActionReference } from './types';
import { Octokit } from '@octokit/rest';
/** Maximum composite-action nesting depth (mirrors the GitHub Actions runner limit). */
export declare const MAX_COMPOSITE_NESTING_DEPTH = 9;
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
/**
 * Convert the link of a `uses` reference (owner/repo or owner/repo/path, without the ref)
 * to a location. Returns null for local references (./path): those point into the repository
 * that runs the workflow, and the actions in there are already found by scanning its files.
 */
export declare function parseActionLink(actionLink: string): ActionLocation | null;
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
export declare function resolveCompositeActions(octokit: Octokit, pat: string, start: ActionLocation[], cache?: ActionFileCache): Promise<ActionReference[]>;
export declare function getAllUsedActionsFromRepo(repo: string, pat: string, octokit: Octokit, cache?: ActionFileCache): Promise<ActionReference[]>;
export declare function run(): Promise<void>;
export {};
