# load-used-actions

[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/devops-actions/load-used-actions/badge)](https://api.securityscorecards.dev/projects/github.com/devops-actions/load-used-actions)

Load used actions from an entire organization, by calling the REST API with a Personal Access Token and loop through all workflows in all repositories in the user account or organization.

The result is stored in a JSON file. The path to that file is in the output `actions-file`, which you can use in a next step with `${{ steps.<step id>.outputs.actions-file }}`. Container images are stored in a separate file, see [Container Images Output](#container-images-output).

## What is scanned
- All workflow files (`.yml` and `.yaml`) in `.github/workflows`.
- All composite actions in the repository: `action.yml` or `action.yaml` in the root and in any subfolder, like `.github/actions/setup/action.yml`. Folders named `node_modules` are skipped.
- The composite actions that are used by those composite actions, up to 9 levels deep. References with a path (`owner/repo/path@ref`) are followed to that path. Nested actions are always read from the default branch of their repository, not from the ref that is used.

Only the default branch of each repository is scanned.

Used for inserting data into the [internal actions marketplace](https://github.com/rajbos/actions-marketplace).

## Example usage
Minimal uses expression to use this action:

``` yaml
uses: devops-actions/load-used-actions@v3.1.0
with: 
    PAT: ${{ secrets.GITHUB_TOKEN }} # use an Access Token with correct permissions to view private repos if you need to
```
Note: the default GITHUB_TOKEN might only have read access to the current repository but can read the public repositories for any organization, depending on the specific setup of the GITHUB_TOKEN. Create a new access token (PAT or use a GitHub App) with `repo` scope to have full read-only access to the organization and use that as a parameter. To learn more about these types of tokens, read this [blogpost](https://devopsjournal.io/blog/2022/01/03/GitHub-Tokens).

### Using a GitHub App (recommended)
Using a [GitHub App](https://docs.github.com/en/apps/creating-github-apps) is preferred over a Personal Access Token (PAT) because:
- **Scoped permissions**: A GitHub App can be granted only the permissions it needs, rather than broad `repo` scope.
- **No user dependency**: Tokens are not tied to a personal account, so they won't break if someone leaves the organization.
- **Higher rate limits**: GitHub Apps have higher API rate limits than PATs.

You can use an action like [actions/create-github-app-token](https://github.com/actions/create-github-app-token) to generate a short-lived token from your GitHub App:

``` yaml
jobs:
  load-all-used-actions:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v1
        id: app-token
        with:
          app-id: ${{ vars.APP_ID }}
          private-key: ${{ secrets.APP_PRIVATE_KEY }}
          owner: ${{ github.repository_owner }}

      - uses: devops-actions/load-used-actions@v3.1.0
        name: Load used actions        
        id: load-actions
        with: 
          PAT: ${{ steps.app-token.outputs.token }}

      - name: Upload result file as artefact
        uses: actions/upload-artifact@v4
        with: 
          name: actions-file
          path: ${{ steps.load-actions.outputs.actions-file }}
```

## Full example
This example shows how to use the action to get a json file with all the used actions in an organization. The json file is uploaded as an artefact in the third step.

|#|Name|Description|
|---|---|---|
|1|Load used actions|Run this action to load all actions used in an organization. Note the id of this step|
|2|Show json file|Read the file with the json value, by using the id of step 1 in `${{ steps.<step id>.outputs.actions-file }}`|
|3|Upload result file as artefact|Upload the json file as an artefact|


``` yaml
jobs:
  load-all-used-actions:
    runs-on: ubuntu-latest
    steps: 
      - uses: devops-actions/load-used-actions@v3.1.0
        name: Load used actions        
        id: load-actions
        with: 
          PAT: ${{ secrets.GITHUB_TOKEN }} # use an Access Token with correct permissions to view private repos if you need to

      - shell: pwsh        
        name: Show json file
        run: cat ${{ steps.load-actions.outputs.actions-file }}
            
      - name: Upload result file as artefact
        uses: actions/upload-artifact@v4
        with: 
          name: actions-file
          path: ${{ steps.load-actions.outputs.actions-file }}
```

## Inputs
|Name|Description|Required|Default|
|---|---|---|---|
|organization|The name of the organization to run on.|No|Current organization|
|PAT|The Personal Access Token (or GitHub App token) to use for the API calls.|Yes|-|
|include-archived-repositories|Include archived repositories in the scan. Set to `false` to skip them.|No|`true`|

## Outputs
|Name|Description|
|---|---|
|actions-file|Path to the JSON file with all the actions and reusable workflows that are used in the organization|
|container-images-file|Path to the JSON file with all the container images that are used. Only set when at least one image was found|

Both paths are relative to the workspace. The outputs are empty when nothing was found.

## Actions output
The file in `actions-file` has this format:
``` json
[
    {
        "type": "action",
        "actionLink": "actions/checkout",
        "count": 2,
        "workflows": [
            {
                "repo": "rajbos/actions-marketplace",
                "workflowFileName": "build-image.yml",
                "actionRef": "v3",
                "actionVersionComment": null
            },
            {
                "repo": "rajbos/actions-marketplace",
                "workflowFileName": ".github/actions/setup/action.yml",
                "actionRef": "6167776d96bd5da05da534aa9cea6d7c786c1c5a",
                "actionVersionComment": null
            }
        ]
    }
]
```
Properties:
|Name|Description|
|----|-----------|
|type|`action`, `reusable workflow` or `container-image`|
|actionLink|The link to the action used in the workflow|
|count|The number of times the action was used|
|workflows|An array of workflows that used the action|

The workflow object has the following properties:
|Name|Description|
|----|-----------|
|repo|The name of the repository that uses the action|
|workflowFileName|The name of the workflow file in the directory `.github/workflows/`, or the path of the action file for a composite action (for example `action.yml` or `.github/actions/setup/action.yml`)|
|actionRef| The 'version' of the reference being used, if any|
|actionVersionComment| The comment after the  version', if any|

## Container Images Output
`container-images-file`: path to a JSON file listing all container images referenced in workflows. This includes:
- Job-level `container` images
- Service/sidecar container images
- Steps using `docker://` references

The JSON format is the same as the actions file, with `type` set to `"container-image"` and `actionLink` containing the image reference.

# Testing / running the code locally
You need Node.js 24. Install the dependencies and run the tests:

``` bash
npm ci
npm test
```

To run the action against an organization, build it and pass the inputs as environment variables. The result is stored in `used-actions.json` in the current folder:

``` bash
npm run build
env INPUT_ORGANIZATION=<organization> INPUT_PAT=<token> node dist/index.js
```

The `dist` folder is committed, so include the new build in your pull request when you change the code.
