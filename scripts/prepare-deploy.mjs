#!/usr/bin/env node
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';

const root = process.cwd();
const staging = join(root, 'deploy-staging');
const siteBase = (process.env.SITE_BASE_URL || 'https://jabmedtech.com').replace(/\/$/, '');

console.log(`Building Astro site for ${siteBase}...`);
execSync('npm run build', {
  stdio: 'inherit',
  env: { ...process.env, SITE_BASE_URL: siteBase },
});

const dist = join(root, 'dist');
if (!existsSync(dist)) {
  console.error('dist/ missing after build');
  process.exit(1);
}

rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
cpSync(dist, staging, { recursive: true });

writeFileSync(
  join(staging, 'robots.txt'),
  `User-agent: *\nAllow: /\n\nSitemap: ${siteBase}/sitemap.xml\n`
);

writeFileSync(
  join(staging, '.htaccess'),
  `# jabmedtech.com — Hostinger / LiteSpeed
ErrorDocument 404 /404.html

<IfModule mod_headers.c>
  Header always set X-Content-Type-Options "nosniff"
  Header always set Referrer-Policy "strict-origin-when-cross-origin"
  Header always set X-Frame-Options "SAMEORIGIN"
  Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
</IfModule>

<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteCond %{HTTP_HOST} ^www\\.jabmedtech\\.com$ [NC]
  RewriteRule ^ https://jabmedtech.com%{REQUEST_URI} [R=301,L]
</IfModule>
`
);

function walkHtml(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'assets' || name === '_astro') continue;
      walkHtml(full, acc);
    } else if (name === 'index.html' || name === '404.html') {
      const rel = full.slice(staging.length).replace(/\\/g, '/');
      if (rel === '/index.html') acc.push('/');
      else if (rel === '/404.html') continue;
      else acc.push(rel.replace(/\/index\.html$/, '/'));
    }
  }
  return acc;
}

const paths = [...new Set(walkHtml(staging))].filter((p) => p !== '/thanks/').sort();
const today = new Date().toISOString().slice(0, 10);
const urls = paths
  .map(
    (p) =>
      `  <url>\n    <loc>${siteBase}${p}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${p === '/' ? '1.0' : '0.7'}</priority>\n  </url>`
  )
  .join('\n');

writeFileSync(
  join(staging, 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
);

console.log(`Prepared deploy staging (${paths.length} sitemap URLs)`);
