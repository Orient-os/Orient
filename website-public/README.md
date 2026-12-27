# ORIENT public website

Build the static English and Arabic pages with Node.js 22.

```sh
node website-public/build.cjs
```

The build creates a new `dist-pages/` directory. Serve that directory with a static host under `/Orient/`. Page links and assets are relative. Canonical, language alternate and Open Graph URLs use one deployment address. It defaults to `https://orient-os.github.io/Orient/`. To override it, set `ORIENT_SITE_URL` in the build environment or set the GitHub Actions repository variable of the same name. The custom 404 resolves its home links against this address, including when it is served for a missing nested route. The separate `website/` directory provides the runtime’s local pages.

The Public Pages workflow builds and tests the artifact on pull requests. Once GitHub Pages uses **GitHub Actions** as its source in the repository’s Pages settings, the workflow deploys successful builds from `main`. The deployment job uses the `github-pages` environment.

The public routes in each language are Home, Product, Approvals, Privacy, Android,
Guide (at the existing /install/ address), Connect, About, Terms, Reports and Contact.
The homepage first shows a prerecorded local ordinary-account personal assistant,
then retains the earlier read-only owner Workbench audit and its recorded evidence.
The ordinary-account deterministic path is gated on Linux, JSON/SQLite and both
feature flags; it does not prove hosted service, inference, or physical-device
synchronization. The site has no task input or execution controls and does not call
the Runtime. Each recording is served as VP9/WebM (preferred) or H.264/MP4
(fallback), loaded only on explicit playback. The separate Connect page
retains the existing explicit local pairing flow; it is not a hosted Runtime.

See [the redesign verification report](review/README.md) for recording provenance,
browser tests and review screenshots. The build copies only the public allowlist;
the review evidence is not part of the deployed artifact.
