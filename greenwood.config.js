// BASE_PATH serves the build from a sub-path, e.g. BASE_PATH=/sci-companion-web for GitHub Pages at
// https://<user>.github.io/sci-companion-web/. Leave it unset to serve from the root.
const basePath = (process.env.BASE_PATH ?? '').replace(/\/+$/, '');

export default {
  workspace: new URL('./src/', import.meta.url),
  basePath,
  devServer: {
    port: 1984,
    hud: true,
  },
  port: 8080,
  prerender: false,
};
