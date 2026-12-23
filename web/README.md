# zyrk website

This Next.js app is the project website. The app lives in `web/`, uses the
repository's zyrk package manager workflow, and is configured for Vercel in
[`vercel.json`](vercel.json).

## Run locally

From the repository root, bootstrap zyrk once and install the site dependencies:

```bash
curl -fsSL https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.sh | sh
cd web
zyrk install --frozen-lockfile
zyrk run dev
```

Open <http://localhost:3000>. Use `zyrk run build` to verify a production
build and `zyrk run start` to serve that build locally.

## Deploy to Vercel

Create a Vercel project from this repository and set its **Root Directory** to
`web`. Vercel reads the install and build commands from `vercel.json`. The
install command fetches `install.sh` from GitHub over HTTPS (a container
scoped to `web/` may not expose the repository parent directory), which
installs the latest zyrk GitHub release (SHA-256 checked) — never an
npm-pinned older build — then installs the site graph with
`zyrk install --frozen-lockfile`. The build runs
the project's `zyrk run build` script.

Two configuration facts keep headless deploys working. First, build approvals
are machine-local by default; if the graph ever gains an install script, its
exact-source approval must be committed in `zyrk-workspace.json` beside the
lockfile (check with `zyrk approve-builds`), or a fresh checkout installs
intentionally unbuilt and refuses `zyrk run`. The current graph has no build
candidates. Second, store packages are symlinks outside the project root, so
`next.config.ts` loads the Turbopack additional-roots adapter committed next
to it; do not remove it without switching the build to `--webpack`. Node is
pinned to `24.x` in `package.json` so Vercel does not drift to a newer major.

The site is in active development; framework compatibility is verified by the
repository's checks and smoke tests rather than assumed from the scaffold.
