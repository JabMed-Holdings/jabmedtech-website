import { defineConfig } from 'astro/config';

const site = (process.env.SITE_BASE_URL || 'https://jabmedtech.com').replace(/\/$/, '');

export default defineConfig({
  site,
  trailingSlash: 'always',
  build: {
    format: 'directory',
  },
});
