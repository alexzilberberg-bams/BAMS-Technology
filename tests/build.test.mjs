import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetVersions, build, listPages, routeFor, STATIC_ASSETS, versionAssetRefs } from '../scripts/build.mjs';
import { evalAttr, parse, render, resolve as resolveExpr } from '../scripts/lib/template.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let out;
let pages;

before(async () => {
  out = mkdtempSync(join(tmpdir(), 'bams-dist-'));
  await build({ srcDir: ROOT, outDir: out, log: () => {} });
  pages = listPages(ROOT);
});
after(() => rmSync(out, { recursive: true, force: true }));

const read = (file) => readFileSync(join(out, file), 'utf8');
// What a non-JS crawler sees: drop inert <template>, scripts and styles.
const visible = (html) => html
  .replace(/<template[\s\S]*?<\/template>/gi, '')
  .replace(/<script[\s\S]*?<\/script>/gi, '')
  .replace(/<style[\s\S]*?<\/style>/gi, '');
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const jsonLd = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const types = (blocks) => blocks.flatMap((b) => [].concat(b['@type']));

describe('template renderer', () => {
  test('resolves paths, indexes, literals and equality like support.js', () => {
    const vals = { a: { b: [{ c: 'x' }] }, k: 'b', n: 2 };
    assert.equal(resolveExpr(vals, 'a.b.0.c'), 'x');
    assert.equal(resolveExpr(vals, 'a[k][0].c'), 'x');
    assert.equal(resolveExpr(vals, "n === 2"), true);
    assert.equal(resolveExpr(vals, '!missing'), true);
    assert.equal(resolveExpr(vals, "'lit'"), 'lit');
  });

  test('expands sc-for / sc-if and escapes interpolated values', () => {
    const tpl = '<ul><sc-for list="{{ items }}" as="it"><sc-if value="{{ it.show }}"><li class="{{ it.cls }}">{{ it.label }}</li></sc-if></sc-for></ul>';
    const html = render(parse(tpl), { items: [{ show: true, cls: 'a', label: '<b>&' }, { show: false, label: 'hidden' }] }, { helmets: [], src: tpl });
    assert.equal(html, '<ul><li class="a">&lt;b&gt;&amp;</li></ul>');
  });

  test('drops event handlers and keeps mixed attribute interpolation', () => {
    const tpl = '<button onClick="{{ go }}" style="color:{{ c }};margin:0">Go</button>';
    assert.equal(render(parse(tpl), { go: () => {}, c: '#fff' }, { helmets: [], src: tpl }), '<button style="color:#fff;margin:0">Go</button>');
    assert.equal(evalAttr('{{ x }}', { x: 3 }), 3);
  });
});

describe('cache busting', () => {
  test('versionAssetRefs rewrites script src and imports, replacing old ?v=', () => {
    const v = { 'bams-data.js': 'aaaaaaaaaa', 'support.js': 'bbbbbbbbbb' };
    const src = `<script src="/support.js" defer></script>import('/bams-data.js');import('./bams-data.js?v=4');x('/support.json');y('/sub/bams-data.js')`;
    assert.equal(versionAssetRefs(src, v), `<script src="/support.js?v=bbbbbbbbbb" defer></script>import('/bams-data.js?v=aaaaaaaaaa');import('/bams-data.js?v=aaaaaaaaaa');x('/support.json');y('/sub/bams-data.js')`);
  });
});

describe('dist output', () => {
  test('every page is built, plus all static assets', () => {
    assert.ok(pages.length >= 17, `expected all site pages, got ${pages.length}`);
    for (const p of pages) assert.ok(existsSync(join(out, p)), `${p} missing from dist`);
    for (const a of STATIC_ASSETS) assert.ok(existsSync(join(out, a)), `${a} missing from dist`);
  });

  test('every page has rendered <h1> text and no unrendered template syntax', () => {
    for (const p of pages) {
      const html = visible(read(p));
      const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
      assert.ok(h1 && text(h1[1]).length > 3, `${p}: no rendered <h1>`);
      assert.ok(!html.includes('{{'), `${p}: unrendered {{ }} placeholder`);
      assert.ok(!/<sc-(for|if)\b/i.test(html), `${p}: leftover <sc-for>/<sc-if>`);
      assert.ok(!/<x-dc\b/i.test(html), `${p}: raw <x-dc> outside <template>`);
    }
  });

  test('pre-rendered pages keep nav, main and footer as real HTML', () => {
    for (const p of pages.filter((f) => f !== '404.html')) {
      const html = visible(read(p));
      assert.match(html, /<nav\b/, `${p}: no <nav>`);
      assert.match(html, /<main\b/, `${p}: no <main>`);
      assert.match(html, /<footer\b[\s\S]*href="\/privacy-policy"/, `${p}: footer links not rendered`);
    }
  });

  test('pre-rendered pages still boot support.js for interactivity', () => {
    for (const p of pages.filter((f) => f !== '404.html')) {
      const html = read(p);
      assert.match(html, /<script src="\/support\.js\?v=[0-9a-f]{10}" defer><\/script>/, `${p}: support.js not loaded (deferred, versioned)`);
      // With support.js deferred, the raw template must stay hidden until it boots.
      assert.match(html.slice(0, html.indexOf('</head>')), /x-dc\{display:none!important\}/, `${p}: raw <x-dc> not hidden before support.js runs`);
      assert.match(html, /<template id="dc-src"><x-dc[\s\S]*<\/x-dc><\/template>/, `${p}: template not preserved`);
      if (readFileSync(join(ROOT, p), 'utf8').includes('data-dc-script')) {
        assert.match(html, /<script type="text\/x-dc" data-dc-script/, `${p}: component logic missing`);
      }
    }
  });

  test('every page has valid JSON-LD, a unique title, a description and a canonical', () => {
    const titles = new Map();
    for (const p of pages) {
      const html = read(p);
      const blocks = jsonLd(html);
      assert.ok(blocks.length > 0, `${p}: no JSON-LD`);
      for (const b of blocks) assert.equal(b['@context'], 'https://schema.org', `${p}: bad @context`);
      const title = /<title>([^<]+)<\/title>/.exec(html)?.[1];
      assert.ok(title, `${p}: no <title>`);
      assert.ok(!titles.has(title), `${p}: title duplicates ${titles.get(title)}`);
      titles.set(title, p);
      assert.match(html, /<meta name="description" content="[^"]{30,}">/, `${p}: no meta description`);
      if (p === '404.html') continue; // served at arbitrary URLs and noindex, so no canonical
      const canon = [...html.matchAll(/<link rel="canonical" href="([^"]+)">/g)].map((m) => m[1]);
      assert.ok(canon.length >= 1, `${p}: no canonical`);
      assert.equal(new Set(canon).size, 1, `${p}: conflicting canonicals`);
      assert.equal(canon[0], 'https://bamstechnology.com' + routeFor(p), `${p}: canonical points elsewhere`);
      // Exactly one, counting the runtime <template> that support.js hydrates from.
      assert.equal((html.match(/rel="canonical"/g) || []).length, 1, `${p}: canonical appears more than once`);
    }
  });

  test('pages.dev deployments are noindex so only bamstechnology.com is indexed', () => {
    const headers = read('_headers');
    for (const host of ['https://:project.pages.dev/*', 'https://:version.:project.pages.dev/*']) {
      const i = headers.indexOf(host);
      assert.ok(i >= 0, `_headers missing ${host}`);
      assert.match(headers.slice(i).split(/\n(?=\S)/)[0], /X-Robots-Tag: noindex/, `${host} not noindex`);
    }
  });

  test('BreadcrumbList on every indexable page', () => {
    for (const p of pages.filter((f) => f !== '404.html')) {
      const crumbs = jsonLd(read(p)).find((b) => b['@type'] === 'BreadcrumbList');
      assert.ok(crumbs, `${p}: no BreadcrumbList`);
      assert.equal(crumbs.itemListElement[0].item, 'https://bamstechnology.com/');
    }
  });

  test('homepage has Organization and ProfessionalService for BAMS Technology Inc.', () => {
    const blocks = jsonLd(read('index.html'));
    const org = blocks.find((b) => b['@type'] === 'Organization');
    assert.equal(org.name, 'BAMS Technology Inc.');
    assert.equal(org.telephone, '+1-754-444-7773');
    assert.equal(org.email, 'info@bamstechnology.com');
    assert.equal(org.founder.name, 'Alex Zilberberg');
    assert.equal(org.areaServed, 'US');
    assert.ok(org.sameAs.some((u) => u.startsWith('https://www.dnb.com/')));
    assert.ok(blocks.find((b) => b['@type'] === 'ProfessionalService'));
  });

  test('service pages have Service + FAQPage built from bams-data.js', () => {
    for (const key of ['managed-it', 'cybersecurity', 'ai-integration', 'tech-advisory', 'custom-software', 'security-cameras']) {
      const html = read(key + '.html');
      const blocks = jsonLd(html);
      const svc = blocks.find((b) => b['@type'] === 'Service');
      assert.ok(svc, `${key}: no Service schema`);
      assert.equal(svc.provider.name, 'BAMS Technology Inc.');
      assert.equal(svc.areaServed, 'US');
      const faq = blocks.find((b) => b['@type'] === 'FAQPage');
      assert.ok(faq && faq.mainEntity.length >= 4, `${key}: FAQPage missing or short`);
      // Each FAQ answer is also visible on the page (Google requires it).
      for (const q of faq.mainEntity) assert.ok(text(visible(html)).includes(q.acceptedAnswer.text), `${key}: FAQ answer not visible`);
      // Every service now has its own sections instead of the generic fallback.
      assert.match(html, /\/\/ THE PROBLEM/, `${key}: no challenges section`);
      assert.match(html, /\/\/ CORE CAPABILITIES/, `${key}: no capabilities section`);
      assert.match(html, /href="\/contact-us"[^>]*>BOOK A FREE ASSESSMENT/, `${key}: bottom CTA not pointing at contact`);
    }
  });

  test('VisitConnect has SoftwareApplication + FAQPage and CTAs to the contact page', () => {
    const html = read('visitconnect.html');
    const t = types(jsonLd(html));
    assert.ok(t.includes('SoftwareApplication') && t.includes('FAQPage'));
    const app = jsonLd(html).find((b) => b['@type'] === 'SoftwareApplication');
    assert.equal(app.applicationCategory, 'HealthApplication');
    assert.equal(app.operatingSystem, 'Web');
    const ctas = [...visible(html).matchAll(/<a href="([^"]+)"[^>]*>BOOK A 15-MINUTE WALKTHROUGH/g)].map((m) => m[1]);
    assert.ok(ctas.length >= 2 && ctas.every((h) => h === '/contact-us?product=visitconnect'), 'walkthrough CTAs');
    assert.match(visible(html), /href="mailto:info@bamstechnology\.com/, 'mailto fallback link');
  });

  test('homepage links to /visitconnect and shows no unverified stats', () => {
    const html = visible(read('index.html'));
    assert.match(html, /href="\/visitconnect"/);
    assert.ok(!html.includes('TECHNOLOGY IMPACT'));
    assert.ok(!/Average Uptime|Enterprise Clients/.test(html), 'unverified uptime/client-count stats are back');
  });

  test('case studies have Article schema', () => {
    for (const p of pages.filter((f) => f.startsWith('case-study/'))) {
      const art = jsonLd(read(p)).find((b) => b['@type'] === 'Article');
      assert.ok(art && art.headline && art.description && art.publisher.name === 'BAMS Technology Inc.', `${p}: Article schema`);
      assert.match(art.datePublished, /^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test('no relative asset links; every local link and asset resolves (nested pages included)', () => {
    const routes = new Set(pages.map(routeFor));
    for (const p of pages) {
      const html = read(p);
      const body = visible(html.slice(0, html.indexOf('</head>'))) + visible(html.slice(html.indexOf('</head>')));
      for (const [, attr, url] of body.matchAll(/\s(src|href)="([^"]*)"/g)) {
        if (/^(https?:|mailto:|tel:|data:|#|\/\/)/.test(url)) continue;
        assert.ok(url.startsWith('/'), `${p}: relative ${attr}="${url}" breaks on nested routes`);
        const path = url.split(/[?#]/)[0];
        if (routes.has(path) || path === '/') continue;
        assert.ok(existsSync(join(out, posix.normalize(path))), `${p}: ${attr}="${url}" does not exist in dist`);
      }
    }
  });

  test('every page has exactly one <h1> and no skipped heading levels', () => {
    for (const p of pages) {
      const levels = [...visible(read(p)).matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
      assert.equal(levels.filter((l) => l === 1).length, 1, `${p}: expected exactly one <h1>`);
      levels.forEach((l, i) => {
        if (i) assert.ok(l <= levels[i - 1] + 1, `${p}: heading jumps from h${levels[i - 1]} to h${l}`);
      });
    }
  });

  test('JSON-LD has no null, undefined or empty values', () => {
    const walk = (v, path, p) => {
      assert.ok(v !== null && v !== undefined && v !== '', `${p}: empty value at ${path}`);
      if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, p));
      else if (typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, p);
    };
    for (const p of pages) {
      assert.ok(!/<script type="application\/ld\+json">[^<]*(undefined|NaN)/.test(read(p)), `${p}: undefined in JSON-LD`);
      jsonLd(read(p)).forEach((b, i) => walk(b, `[${i}]`, p));
    }
  });

  test('Organization and ProfessionalService carry full entity grounding', () => {
    const blocks = jsonLd(read('index.html'));
    for (const type of ['Organization', 'ProfessionalService']) {
      const e = blocks.find((b) => b['@type'] === type);
      assert.equal(e.legalName, 'BAMS Technology Inc.', type);
      assert.equal(e.url, 'https://bamstechnology.com', type);
      assert.equal(e.email, 'info@bamstechnology.com', type);
      assert.equal(e.telephone, '+1-754-444-7773', type);
      assert.ok(e.logo, type);
      for (const k of ['Managed IT Services', 'Cybersecurity', 'SOC Monitoring', 'Penetration Testing', 'AI Integration', 'Custom Software Development', 'IP Security Cameras']) {
        assert.ok(e.knowsAbout.includes(k), `${type}.knowsAbout missing ${k}`);
      }
    }
  });

  test('service pages: direct answer, offer catalog, FAQ schema mirrors visible FAQ, related services', () => {
    for (const key of ['managed-it', 'cybersecurity', 'ai-integration', 'tech-advisory', 'custom-software', 'security-cameras']) {
      const html = read(key + '.html');
      const vis = visible(html);
      const svc = jsonLd(html).find((b) => b['@type'] === 'Service');
      assert.equal(svc.provider['@id'], 'https://bamstechnology.com/#organization');
      assert.ok(svc.serviceType && svc.areaServed === 'US');
      assert.ok(svc.hasOfferCatalog.itemListElement.length >= 4, `${key}: offer catalog`);
      const words = svc.disambiguatingDescription.split(/\s+/).length;
      assert.ok(words >= 40 && words <= 55, `${key}: direct answer is ${words} words`);
      assert.ok(text(vis).includes(svc.disambiguatingDescription), `${key}: direct answer not visible`);
      // FAQPage must be exactly the questions and answers shown on the page.
      const faq = jsonLd(html).find((b) => b['@type'] === 'FAQPage');
      const section = /<section id="faq"[\s\S]*?<\/section>/.exec(vis)[0];
      const shownQ = [...section.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g)].map((m) => text(m[1]).replace(/&#39;|&#x27;/g, "'"));
      const shownA = [...section.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map((m) => text(m[1]).replace(/&#39;|&#x27;/g, "'"));
      assert.deepEqual(faq.mainEntity.map((q) => q.name), shownQ, `${key}: FAQ questions differ`);
      assert.deepEqual(faq.mainEntity.map((q) => q.acceptedAnswer.text), shownA, `${key}: FAQ answers differ`);
      const related = /<section id="related-services"[\s\S]*?<\/section>/.exec(vis);
      assert.ok(related, `${key}: no related services`);
      const links = [...related[0].matchAll(/href="(\/[a-z-]+)"/g)].map((m) => m[1]);
      assert.ok(links.length >= 2 && !links.includes('/' + key), `${key}: related links ${links}`);
    }
  });

  test('visible breadcrumbs match the BreadcrumbList schema', () => {
    for (const p of pages.filter((f) => /^(case-stud|managed-it|cybersecurity|ai-integration|tech-advisory|custom-software|security-cameras)/.test(f))) {
      const html = read(p);
      const nav = /<nav aria-label="Breadcrumb"[\s\S]*?<\/nav>/.exec(visible(html));
      assert.ok(nav, `${p}: no visible breadcrumbs`);
      const shown = [...nav[0].matchAll(/<li(?![^>]*aria-hidden)[^>]*>([\s\S]*?)<\/li>/g)].map((m) => text(m[1]).replace(/&#39;|&#x27;/g, "'"));
      const schemaNames = jsonLd(html).find((b) => b['@type'] === 'BreadcrumbList').itemListElement.map((i) => i.name);
      assert.deepEqual(shown, schemaNames, `${p}: breadcrumbs differ from schema`);
    }
  });

  test('sitemap lists every indexable page and not /404; robots allows llms files', () => {
    const xml = read('sitemap.xml');
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
    const expected = pages.filter((p) => p !== '404.html').map(routeFor);
    assert.deepEqual([...locs].sort(), [...expected].sort());
    const robots = read('robots.txt');
    assert.match(robots, /^Allow: \/llms\.txt$/m);
    assert.match(robots, /^Allow: \/llms-full\.txt$/m);
  });

  test('llms-full.txt carries every service FAQ and case study', async () => {
    const full = read('llms-full.txt');
    const data = await import('data:text/javascript;base64,' + readFileSync(join(ROOT, 'bams-data.js')).toString('base64'));
    for (const s of data.services) {
      assert.ok(full.includes('### ' + s.title), `llms-full missing ${s.title}`);
      for (const f of s.faqs) assert.ok(full.includes(f.q), `llms-full missing FAQ: ${f.q}`);
    }
    for (const c of data.caseStudies) assert.ok(full.includes(c.outcome), `llms-full missing case study ${c.key}`);
    assert.match(full, /## VisitConnect/);
    assert.match(read('llms.txt'), /llms-full\.txt/);
  });

  test('sitemap lastmod dates are real dates and llms.txt ships', () => {
    const xml = read('sitemap.xml');
    const mods = [...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
    assert.ok(mods.length >= 16);
    for (const d of mods) assert.match(d, /^\d{4}-\d{2}-\d{2}$/);
    const llms = read('llms.txt');
    assert.match(llms, /^# BAMS Technology/);
    for (const path of ['/managed-it', '/cybersecurity', '/ai-integration', '/tech-advisory', '/custom-software', '/security-cameras', '/visitconnect', '/case-studies', '/partners', '/contact-us']) {
      assert.ok(llms.includes('https://bamstechnology.com' + path), `llms.txt missing ${path}`);
    }
  });

  test('bams-data.js and support.js URLs carry the current content hash everywhere', () => {
    const v = assetVersions(ROOT);
    for (const p of [...pages, 'ServicePage.dc.html']) {
      const html = read(p);
      for (const [name, hash] of Object.entries(v)) {
        for (const m of html.matchAll(new RegExp(`/${name.replace('.', '\\.')}[^"')\\s]*`, 'g'))) {
          assert.equal(m[0], `/${name}?v=${hash}`, `${p}: unversioned or stale ${m[0]}`);
        }
      }
    }
    assert.match(read('index.html'), new RegExp(`import\\('/bams-data\\.js\\?v=${v['bams-data.js']}'\\)`));
    assert.match(read('ServicePage.dc.html'), new RegExp(`import\\('/bams-data\\.js\\?v=${v['bams-data.js']}'\\)`));
  });

  test('source pages use bare root-relative script paths (the build adds versions)', () => {
    for (const p of [...pages, 'ServicePage.dc.html']) {
      const src = readFileSync(join(ROOT, p), 'utf8');
      assert.ok(!/bams-data\.js\?v=|\.\/bams-data\.js|\.\/support\.js|support\.js\?v=/.test(src), `${p}: hand-versioned or relative script path`);
    }
  });

  test('no third-party D&B iframe; the local badge links to the D&B profile', () => {
    for (const p of pages.filter((f) => f !== '404.html')) {
      const html = read(p);
      assert.ok(!html.includes('dunsregistered.com') && !html.includes('TpTpmsSealIFrm'), `${p}: D&B iframe still present`);
      assert.match(visible(html), /<a href="https:\/\/www\.dnb\.com\/business-directory\/[^"]+" target="_blank" rel="noopener noreferrer"[^>]*>\s*<img src="\/assets\/dnb-small-business-badge\.webp"/, `${p}: D&B badge link missing`);
    }
  });

  test('partner logos are served locally and partner programs link out', async () => {
    const data = await import(join(ROOT, 'bams-data.js'));
    for (const [name, url] of data.partnersRaw) {
      assert.match(url, /^\/assets\/partners\//, `${name}: logo not local`);
      assert.ok(existsSync(join(out, url)), `${name}: ${url} missing`);
    }
    for (const pp of data.partnerPrograms) assert.ok(existsSync(join(out, pp.logoUrl)), `${pp.name}: ${pp.logoUrl} missing`);
    const html = visible(read('partners.html'));
    assert.ok(!html.includes('website-files.com'), 'partners page still hotlinks Webflow CDN');
    for (const [name, url] of data.partnersRaw) assert.ok(html.includes(`<img src="${url}" alt="${name}"`), `${name}: logo not rendered`);
    for (const pp of data.partnerPrograms) {
      const links = [...html.matchAll(new RegExp(`<a href="${pp.href.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}" target="_blank" rel="noopener noreferrer"`, 'g'))];
      assert.ok(links.length >= 2, `${pp.name}: logo and Visit link should both point at ${pp.href}`);
    }
    assert.ok(!html.includes('Back to Home'), 'redundant Back to Home link');
    assert.match(html, /<section id="get-started"[\s\S]*href="\/contact-us"[\s\S]*<\/main>/, 'partners closing CTA');
  });

  test('homepage ticker states capabilities, not fake live metrics, and ends with a CTA', async () => {
    const data = await import(join(ROOT, 'bams-data.js'));
    for (const t of data.tickerItems) assert.ok(!/:\s*[\d,.]+|TODAY|BLOCKED|ONLINE|\bAVG\b/.test(t), `ticker looks like a live metric: ${t}`);
    const html = visible(read('index.html'));
    for (const t of data.tickerItems) assert.ok(text(html).includes(t), `ticker item not rendered: ${t}`);
    const cta = /<section id="get-started"[\s\S]*?<\/section>\s*<\/main>/.exec(html);
    assert.ok(cta, 'closing CTA must be the last section before </main>');
    assert.match(cta[0], /href="\/contact-us"/);
    assert.match(cta[0], /href="tel:\+17544447773"/);
  });

  test('legal pages use the standard site navigation', () => {
    const nav = (h) => /<nav\b[\s\S]*?<\/nav>/.exec(visible(h))[0].replace(/<a href="tel[\s\S]*$/, '');
    const reference = nav(read('index.html'));
    for (const p of ['privacy-policy.html', 'terms-of-service.html']) {
      const html = read(p);
      assert.ok(!html.includes('legal-nav'), `${p}: old legal navbar`);
      assert.equal(nav(html), reference, `${p}: nav differs from the site nav`);
    }
  });

  test('every service has a distinct icon', async () => {
    const { services } = await import(join(ROOT, 'bams-data.js'));
    assert.equal(new Set(services.map((s) => s.icon)).size, services.length);
  });
});
