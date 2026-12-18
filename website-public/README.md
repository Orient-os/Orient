# ORIENT ONE public website

Build the static English and Arabic pages with Node.js 22.

```sh
node website-public/build.cjs
```

The build creates a new `dist-pages/` directory. Serve that directory with a static host under `/Orient/`. Page links and assets are relative. Canonical, language alternate and Open Graph URLs use the public GitHub Pages address. The separate `website/` directory provides the runtime’s local pages.

The Public Pages workflow builds and tests the artifact on pull requests. Once GitHub Pages uses **GitHub Actions** as its source in the repository’s Pages settings, the workflow deploys successful builds from `main`. The deployment job uses the `github-pages` environment.
