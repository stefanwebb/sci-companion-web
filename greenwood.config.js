export default {
  workspace: new URL('./src/', import.meta.url),
  devServer: {
    port: 1984,
    hud: true,
  },
  port: 8080,
  prerender: false,
};
