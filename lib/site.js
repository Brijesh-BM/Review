// What search engines and link previews see: robots.txt, sitemap.xml and the absolute links in each page's head.
// All of it needs the public address (SITE_URL). Without one, search engines are asked to stay away.
const fsp = require('fs').promises;
const path = require('path');

// Pages anyone can open. The photo page needs an account, so it stays out of search results.
const PAGES = ['/', '/faq.html', '/terms.html', '/privacy.html'];
const MARK = '<!-- site-url -->';
const SHARE_IMAGE = '/share.png';

/** "video.example.com" or "https://video.example.com/" -> "https://video.example.com"; '' when unset or not a web address. */
function siteOrigin(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.origin : '';
  } catch {
    return '';
  }
}

function robots(origin) {
  if (!origin) return 'User-agent: *\nDisallow: /\n';
  return `User-agent: *\nDisallow: /api/\nDisallow: /previews/\n\nSitemap: ${origin}/sitemap.xml\n`;
}

function sitemap(origin) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + PAGES.map((p) => `  <url><loc>${origin}${p}</loc></url>\n`).join('') + '</urlset>\n';
}

/** The tags that must hold full addresses; put where a page has MARK. */
function headTags(origin, page) {
  if (!origin) return '';
  const url = origin + page;
  return [
    `<link rel="canonical" href="${url}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:image" content="${origin}${SHARE_IMAGE}">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="Revive: restore old film and photos">',
    '<meta name="twitter:card" content="summary_large_image">',
  ].join('\n');
}

/** One of our HTML pages, ready to send. */
async function page(file, origin) {
  const name = path.basename(file);
  const html = await fsp.readFile(file, 'utf8');
  return html.replace(MARK, () => headTags(origin, name === 'index.html' ? '/' : `/${name}`));
}

module.exports = { siteOrigin, robots, sitemap, page, PAGES, MARK };
