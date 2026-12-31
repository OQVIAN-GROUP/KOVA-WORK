# KOVA GitHub Action

Run the headless `kova` CLI directly in CI or pull requests using `.github/actions/kova-action/action.yml`.

## Example PR Review Workflow

```yaml
name: KOVA PR Review
on:
  pull_request:
    types: [opened, synchronize]

jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: OQVIAN-GROUP/KOVA-WORK/.github/actions/kova-action@main
        with:
          prompt: "Review this pull request for bugs, security issues, and missing tests."
          provider: openai-api
          model: gpt-5
          permission-mode: plan
          effort: medium
          post-pr-comment: "true"
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

## Inputs

- `prompt` (required) — Task prompt for KOVA
- `provider` (default: `openai-api`) — Provider id
- `model` (optional) — Model id override
- `permission-mode` (default: `plan`) — `plan | ask | manual | accept_edits | bypass`
- `effort` (default: `medium`) — `auto | low | medium | high`
- `max-turns` (default: `12`) — Maximum agent turns
- `cwd` (default: `.`) — Repository directory
- `agent` (optional) — Custom agent persona name
- `kova-version` (default: `latest`) — Release tag to install
- `post-pr-comment` (default: `false`) — Post output to the pull request
