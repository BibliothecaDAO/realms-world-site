import test, { after, before } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { prerenderToNodeStream } from "react-dom/static";
import { createServer } from "vite";
import { generate } from "../scripts/generate-scroll-posts.mjs";
import { games, gameStatusText, pagePlayNowUrl, pickGames, playNowUrl, showsLiveStamp } from "../src/data/games.ts";

const ROOT = process.cwd();
const APP_ENTRY = "virtual:site-render-test-app";
const FRONTIER_LABEL = "Season 2: launching January 2027";
const FRONTIER_ART = "/games/frontier/settlement-at-dawn.webp";
const BLITZ_ART = "/games/blitz/soldiers-in-rain.webp";
const ETERNUM_ART = "/games/realms-eternum/alpine-war-council.webp";
const FRONTIER_BLURB =
  "Frontier is a free-to-play, roguelite strategy game in which players explore the world, fight beasts, capture resources to upgrade their Realm, and descend into the ethereal plane to compete for glory. Work with others from your order to build a Hyperstructure and overcome the mist, winning a share of prize $LORDS based on your contribution.";
const FRONTIER_DETAIL =
  "Every day is one expedition. Send armies of Knights, Crossbows, and Scouts across a fresh map to explore, clear the beasts that guard it, and send what they find home. Armies take Oaths and carry relics that sharpen the day's fights. When the day ends, the mist consumes the map and every army, and your Realm keeps all it earned, so each day can start a little stronger. Spires lead down to the Deep, a map every Realm shares, where armies fight armies for the sites that matter. Pick an Aspect, hold sites in the Deep with your mates, and build your Aspect's Hyperstructure. The first to finish wins the age, and the prize $LORDS are shared by contribution, measured in Glory.";
const TAKEN_DOWN_SLUG = "eternum-agent-first-design";

function read(relPath) {
  return readFileSync(join(ROOT, relPath), "utf8");
}

let vite;
let cacheDir;
const pages = {};
let takenDownRoute;
const notLive = {};
let reorderSlugs = false;
const blitzFirst = {};

// Renders a route through the app's real router, loaders and components.
async function loadRoute(path, app) {
  const router = app.createRouter({
    routeTree: app.routeTree,
    context: { queryClient: app.queryClient },
    history: app.createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return router;
}

async function renderRoute(path, app) {
  const router = await loadRoute(path, app);
  return renderTree(createElement(app.RouterProvider, { router }), app, path);
}

async function renderTree(element, app, name) {
  const errors = [];
  const { prelude } = await prerenderToNodeStream(
    createElement(app.QueryClientProvider, { client: app.queryClient }, element),
    {
      // Without this, React moves large sections to the end of the document.
      progressiveChunkSize: Infinity,
      onError: (error) => {
        errors.push(error);
      },
    }
  );
  let html = "";
  for await (const chunk of prelude) html += chunk;

  assert.deepEqual(errors, [], `Expected ${name} to render without errors`);
  assert.doesNotMatch(html, /<template id="B:/, `Expected no unfinished section on ${name}`);
  return html;
}

before(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "site-render-test-"));
  vite = await createServer({
    root: ROOT,
    configFile: false,
    cacheDir,
    mode: "production",
    appType: "custom",
    logLevel: "error",
    css: { postcss: { plugins: [] } },
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { "@": join(ROOT, "src") } },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    // Resolving these from inside the app gives the same router instance the routes use.
    plugins: [
      {
        name: "site-render-test-app",
        resolveId: (id) => (id === APP_ENTRY ? `\0${APP_ENTRY}` : null),
        load: (id) =>
          id === `\0${APP_ENTRY}`
            ? `export { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
               export { QueryClientProvider } from "@tanstack/react-query";
               export { queryClient } from "/src/lib/queryClient.ts";
               export { routeTree } from "/src/routeTree.gen.ts";`
            : null,
        transform: (code, id) =>
          reorderSlugs && id.endsWith("/src/data/games.ts")
            ? code.replace('["frontier", "blitz", "realms-eternum"]', '["blitz", "frontier", "realms-eternum"]')
            : null,
      },
    ],
  });

  // The staking hook logs on every render, which would bury the test report.
  const log = console.log;
  console.log = () => {};
  try {
    const app = await vite.ssrLoadModule(APP_ENTRY);
    pages.home = await renderRoute("/", app);
    pages.games = await renderRoute("/games", app);
    pages.frontier = await renderRoute("/games/frontier", app);
    pages.blitz = await renderRoute("/games/blitz", app);
    pages.zkube = await renderRoute("/games/zkube", app);
    pages.eternum = await renderRoute("/games/realms-eternum", app);
    pages.scroll = await renderRoute("/scroll", app);
    // The home page mounts this section on scroll, so it renders on its own.
    const { EconomicsSection } = await vite.ssrLoadModule("/src/components/sections/EconomicsSection.tsx");
    pages.economics = await renderTree(createElement(EconomicsSection), app, "the economics section");
    takenDownRoute = (await loadRoute(`/scroll/${TAKEN_DOWN_SLUG}`, app)).state;

    // The same route when a newer post, with no art of its own, takes the slot.
    const { scrollPosts } = await vite.ssrLoadModule("/src/generated/scroll-posts.ts");
    const { featureImage: _image, featureImageAlt: _alt, ...plain } = scrollPosts[0];
    scrollPosts.unshift({ ...plain, slug: "newer-dispatch", title: "A Newer Dispatch" });
    pages.scrollPlain = await renderRoute("/scroll", app);
    scrollPosts.shift();

    // The same pages with the one-line switch turned back, as before Frontier went live.
    const { games: appGames } = await vite.ssrLoadModule("/src/data/games.ts");
    const frontier = appGames.find((game) => game.slug === "frontier");
    frontier.isLive = false;
    notLive.home = await renderRoute("/", app);
    notLive.frontier = await renderRoute("/games/frontier", app);
    // /games the same way, with Eternum on the one status no game has today.
    const eternum = appGames.find((game) => game.slug === "realms-eternum");
    eternum.status = "testnet";
    notLive.games = await renderRoute("/games", app);
    eternum.status = "development";
    frontier.isLive = true;

    // The same pages, freshly loaded, with another game first in the shared list.
    reorderSlugs = true;
    vite.moduleGraph.invalidateAll();
    const reordered = await vite.ssrLoadModule(APP_ENTRY);
    blitzFirst.home = await renderRoute("/", reordered);
    blitzFirst.games = await renderRoute("/games", reordered);
  } finally {
    console.log = log;
  }
});

after(async () => {
  await vite?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

function decode(html) {
  return html
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function between(html, start, end) {
  const from = html.indexOf(start);
  assert.notEqual(from, -1, `Expected "${start}" on the page`);
  const to = html.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `Expected "${end}" after "${start}"`);
  return html.slice(from + start.length, to);
}

// The page's group labels and card titles, in the order a visitor reads them.
function listing(html) {
  return [
    ...html.matchAll(/<(h2|h3|p)\b([^>]*)>([^<]*)<\/\1>/g),
  ]
    .filter(([, tag, attrs]) => tag !== "p" || attrs.includes("realm-banner"))
    .map(([, , , text]) => decode(text).trim());
}

function homeGames() {
  return between(pages.home, 'id="games"', 'id="economics"');
}

function gamesDirectory(html = pages.games) {
  return html.slice(html.indexOf("</header>"));
}

// One card's markup: from its opening tag to the next card of the same kind.
function card(html, tag, title) {
  const found = html
    .split(`<${tag} `)
    .slice(1)
    .filter((part) => part.includes(`>${title}</h3>`));
  assert.equal(found.length, 1, `Expected one <${tag}> card titled ${title}`);
  return found[0];
}

// A page's feature: from its Featured Game banner to the first card under it.
function homeFeature(html = homeGames()) {
  return between(html, "Featured Game", "<article ");
}

function gamesFeature() {
  return between(gamesDirectory(), "Featured Game", 'class="grid grid-cols-1 gap-5 md:grid-cols-2');
}

function links(html) {
  return [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([^<]+)/g)].map(([, href, text]) => [text.trim(), href]);
}

function shownText(html) {
  return [...html.matchAll(/>([^<]+)</g)].map(([, text]) => decode(text).trim());
}

test("/games features Frontier, then Blitz and Eternum, above other studios' games", () => {
  assert.deepEqual(listing(gamesDirectory()), [
    "Realms Games",
    "Featured Game",
    "Realms: Frontier",
    "Realms: Blitz",
    "Realms: Eternum",
    "Games from Other Studios",
    "Loot Survivor",
    "zKube",
    "Pistols at Dawn",
  ]);
});

test("The home page features Frontier, then Blitz and Eternum, above other studios' games", () => {
  assert.deepEqual(listing(homeGames()), [
    "REALMS GAMES",
    "Realms: Frontier",
    "Realms: Blitz",
    "Realms: Eternum",
    "Games from Other Studios",
    "Loot Survivor",
    "zKube",
  ]);
});

test("Both pages lead with the first slug in the shared list", () => {
  const home = between(blitzFirst.home, 'id="games"', 'id="economics"');
  const lead = ["Realms: Blitz", "Realms: Frontier", "Realms: Eternum"];

  assert.deepEqual(listing(home).slice(1, 4), lead);
  assert.ok(shownText(homeFeature(home)).includes("Realms: Blitz"), "Expected Blitz in the home feature");
  assert.deepEqual(listing(blitzFirst.games.slice(blitzFirst.games.indexOf("</header>"))).slice(2, 5), lead);
});

test("Both features show Frontier's date above the title, with no Live stamp", () => {
  for (const shown of [shownText(homeFeature()), shownText(gamesFeature())]) {
    assert.ok(!shown.includes("Live"), `Expected no Live among ${shown}`);
    assert.ok(shown.includes(FRONTIER_LABEL), `Expected the label among ${shown}`);
    assert.ok(shown.indexOf(FRONTIER_LABEL) < shown.indexOf("Realms: Frontier"), `Expected the chips before the title among ${shown}`);
  }
});

test("/games features Frontier with both texts and exactly its three tags", () => {
  const feature = gamesFeature();
  const shown = shownText(feature);

  assert.ok(shown.includes("Realms: Frontier"));
  assert.ok(shown.includes(FRONTIER_BLURB), "Expected the blurb");
  assert.ok(shown.includes(FRONTIER_DETAIL), "Expected the explainer");
  assert.deepEqual(
    [...feature.matchAll(/<span class="rounded-md[^"]*">([^<]*)</g)].map(([, tag]) => tag),
    ["Roguelite", "Strategy", "Free to play"]
  );
});

test("Frontier's own page lists the same three tags", () => {
  const genres = between(pages.frontier, ">Genres</h3>", "</div>");

  assert.deepEqual(
    shownText(genres).filter(Boolean),
    ["Roguelite", "Strategy", "Free to play"]
  );
});

test("The home page features Frontier with the blurb and exact pills, without the explainer", () => {
  const feature = homeFeature();
  const shown = shownText(feature);

  assert.ok(shown.includes("Realms: Frontier"));
  assert.ok(shown.includes(FRONTIER_BLURB), "Expected the blurb");
  assert.ok(!shown.includes(FRONTIER_DETAIL), "Expected the explainer to stay on /games");
  for (const [label, detail] of [
    ["Roguelite Strategy", "Explore, fight beasts, and upgrade your Realm"],
    ["Free to Play", "Found your Realm for free"],
    ["Prize $LORDS", "Aspects share the prize by Glory"],
  ]) {
    assert.ok(shown.indexOf(detail) === shown.indexOf(label) + 1, `Expected ${label} with its detail among ${shown}`);
  }
});

test("Frontier's primary actions follow isLive", () => {
  assert.deepEqual(links(homeFeature()), [
    ["Enter Frontier", "https://play.realms.party"],
    ["Learn More", "/games/frontier"],
  ]);
  assert.ok(!shownText(homeFeature()).includes("Live"));
  assert.ok(shownText(homeFeature()).includes(FRONTIER_LABEL));
  assert.match(pages.frontier, /Play Now/);

  const before = homeFeature(between(notLive.home, 'id="games"', 'id="economics"'));
  assert.deepEqual(links(before), [
    ["How to Play", "https://docs.realms.party/frontier"],
    ["Learn More", "/games/frontier"],
  ]);
  assert.ok(shownText(before).includes(FRONTIER_LABEL));
  assert.ok(!shownText(before).includes("Live"));
  assert.doesNotMatch(notLive.frontier, /Play Now/);
});

test("Both Frontier features show the settlement at dawn, and the art it replaced is gone", () => {
  for (const art of [
    between(homeGames(), "All Games", "Featured Game"),
    between(gamesDirectory(), "realm-games-feature", "Featured Game"),
  ]) {
    const images = art.match(/<img\b[^>]*>/g);
    assert.equal(images.length, 1);
    assert.match(images[0], new RegExp(`src="${FRONTIER_ART}"`));
    assert.match(images[0], /object-cover/);
  }
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(html, /emblem\.png|storm-castle/, `Expected no replaced art on ${name}`);
  }
  assert.equal(existsSync(join(ROOT, "public/games/frontier/emblem.png")), false);
  assert.equal(existsSync(join(ROOT, "public/games/frontier/storm-castle.webp")), false);
  assert.ok(statSync(join(ROOT, `public${FRONTIER_ART}`)).size <= 256000);
});

test("Both Frontier features hold the top of the settlement art, so widening crops only the bottom", () => {
  for (const art of [
    between(homeGames(), "All Games", "Featured Game"),
    between(gamesDirectory(), "realm-games-feature", "Featured Game"),
  ]) {
    const classes = art.match(/<img\b[^>]*>/)[0].match(/class="([^"]*)"/)[1].split(/\s+/);
    const positions = classes.filter((name) => /(^|:)object-(?!cover$|contain$)/.test(name));
    assert.ok(positions.length > 0, "Expected an explicit crop position");
    for (const position of positions) {
      assert.match(position, /object-(\[\d+%_0%\]|top|left-top|right-top)$/, `Expected ${position} to hold the top`);
    }
    // A zoom from the center would push the top out of the frame.
    assert.ok(classes.includes("origin-top"), "Expected the art to scale from its top edge");
  }
});

test("Blitz is an ordinary card, first under each feature", () => {
  const home = card(homeGames(), "article", "Realms: Blitz");
  const directory = card(gamesDirectory(), "button", "Realms: Blitz");

  assert.ok(homeGames().indexOf(">Realms: Blitz</h3>") < homeGames().indexOf(">Realms: Eternum</h3>"));
  assert.ok(gamesDirectory().indexOf(">Realms: Blitz</h3>") < gamesDirectory().indexOf(">Realms: Eternum</h3>"));
  for (const blitz of [home, directory]) {
    assert.match(blitz.match(/<img\b[^>]*>/)[0], new RegExp(`src="${BLITZ_ART}"`));
    assert.match(blitz.match(/<img\b[^>]*>/)[0], /object-cover/);
    assert.ok(shownText(blitz).some((text) => text.startsWith("Blitz is a one-hour onchain RTS")));
  }
  assert.doesNotMatch(home, /Play Now/);
});

test("Blitz's page has one Play Now to play.realms.party, and its cards have none", () => {
  const [blitz] = pickGames(["blitz"]);

  assert.equal(pagePlayNowUrl(blitz), "https://play.realms.party");
  assert.equal(playNowUrl(blitz), undefined);
  assert.match(pages.blitz, /Play Now/);
  assert.equal(pages.blitz.match(/Play Now/g).length, 1);
  assert.doesNotMatch(card(homeGames(), "article", "Realms: Blitz"), /Play Now/);
  assert.doesNotMatch(card(gamesDirectory(), "button", "Realms: Blitz"), /Play Now/);
});

test("No page links to the Blitz website, and Blitz's page has no Website button", () => {
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(html, /blitz\.realms\.world/, `Expected no link to the Blitz website on ${name}`);
  }
  assert.doesNotMatch(pages.blitz, />\s*Website\s*</);
  assert.match(pages.frontier, /Play Now/);
  assert.match(homeGames(), /Play Now/, "Expected the other live games to keep Play Now");
});

test("Blitz's own page shows the soldiers in rain, and nothing renders the old card", () => {
  const images = pages.blitz.match(/<img\b[^>]*>/g);
  assert.ok(images.some((image) => image.includes(`src="${BLITZ_ART}"`)));
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(html, /blitz-card/, `Expected no old Blitz card on ${name}`);
  }
  assert.equal(existsSync(join(ROOT, "public/brand/blitz-card.png")), false);
  assert.ok(statSync(join(ROOT, `public${BLITZ_ART}`)).size <= 256000);
});

test("Eternum's cards show the war council, and nothing renders the old cover", () => {
  const home = card(homeGames(), "article", "Realms: Eternum");
  const directory = card(gamesDirectory(), "button", "Realms: Eternum");

  for (const eternum of [home, directory]) {
    assert.match(eternum.match(/<img\b[^>]*>/)[0], new RegExp(`src="${ETERNUM_ART}"`));
    assert.match(eternum.match(/<img\b[^>]*>/)[0], /object-cover/);
  }
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(html, /realms-eternum\/cover/, `Expected no old Eternum cover on ${name}`);
  }
  assert.equal(existsSync(join(ROOT, "public/games/realms-eternum/cover.png")), false);
  assert.ok(statSync(join(ROOT, `public${ETERNUM_ART}`)).size <= 256000);
});

test("No rendered page says test LORDS", () => {
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(decode(html), /test LORDS/i, `Expected no test LORDS on ${name}`);
  }
  const frontier = shownText(pages.frontier).join(" ");
  assert.ok(frontier.includes("No $LORDS are found along the way."));
  for (const gone of ["Chests pay LORDS", "a missing point", "Devcon", "on any day of the season"]) {
    assert.ok(!frontier.includes(gone), `Expected Frontier's page to drop "${gone}"`);
  }
  assert.ok(frontier.includes("lasts 8 to 24 hours."));
});

// The classes of the button or link whose text is the given label.
function actionClasses(html, label) {
  const at = html.indexOf(`${label}<`);
  assert.notEqual(at, -1, `Expected ${label} on the page`);
  const tag = html.slice(Math.max(html.lastIndexOf("<button ", at), html.lastIndexOf("<a ", at)), at);
  return tag.match(/class="([^"]*)"/)[1];
}

const GOLD = "bg-primary text-primary-foreground";

test("Play Now is the gold action on a live game's page, and How to Play is gold without it", () => {
  assert.ok(actionClasses(pages.frontier, "Play Now").includes(GOLD), "Expected Play Now in gold");
  assert.ok(!actionClasses(pages.frontier, "How to Play").includes(GOLD), "Expected How to Play outlined beside Play Now");
  assert.ok(actionClasses(notLive.frontier, "How to Play").includes(GOLD), "Expected How to Play in gold without Play Now");
});

test("The Live badge on a game's page does not animate", () => {
  const badge = between(pages.zkube, "</h1>", "Live<");
  const tag = badge.slice(badge.lastIndexOf('<span class="inline-flex'));
  assert.match(tag, /^<span class="inline-flex[^"]*">/, `Expected a plain Live badge, got ${tag}`);
});

test("Frontier's page shows its date with no Live stamp, and the date on its Game Status card", () => {
  const chip = between(pages.frontier, "</h1>", "Play Now");
  const statusCard = between(pages.frontier, "Game Status", 'id="frontier-day"');

  assert.ok(!shownText(chip).includes("Live"), "Expected no Live in the page chips");
  assert.ok(shownText(chip).includes(FRONTIER_LABEL), "Expected the label in the page chip");
  assert.ok(shownText(statusCard).includes(FRONTIER_LABEL), "Expected the label in the Game Status card");
});

test("Frontier's page shows six illustrated cards, each with a picture, a title in the title face and its text", () => {
  const CARDS = [
    ["One day, one expedition", "hourglass", "Each day a new map opens around your Realm and lasts 8 to 24 hours."],
    ["The mist forgets. Your Realm remembers.", "realm-2", "At the day's end the mist consumes the map"],
    ["Go down to the Deep", "depth-3", "Spires lead down through the map to the Deep, the ethereal plane every Realm shares."],
    ["Pick an Aspect", ["aspect-luminary", "aspect-havoc", "aspect-prowess", "aspect-insight"], "Pick one of four Aspects, the teams of Frontier: Luminary, Havoc, Prowess, or Insight. Keep it all season."],
    ["Share the prize", "crown", "Glory is your score."],
    ["Free to play", "realm-0", "Founding your Realm costs nothing."],
  ];
  const html = decode(pages.frontier);

  for (const [title, art, text] of CARDS) {
    const files = [art].flat();
    const heading = html.indexOf(`>${title}</h`);
    const pictures = files.map((file) => html.indexOf(`<img src="/games/frontier/${file}.webp"`));
    assert.ok(pictures.every((at, i) => at !== -1 && at < heading && (i === 0 || at > pictures[i - 1])), `Expected ${files} in order before the ${title} card title`);
    assert.ok(heading - pictures.at(-1) < 400, `Expected ${files.at(-1)} directly before the ${title} card title`);
    assert.match(html.slice(html.lastIndexOf("<h", heading), heading), /class="realm-title /, `Expected ${title} in the title face`);
    assert.ok(html.indexOf(text, heading) > heading, `Expected the text of ${title}`);
    for (const file of files) {
      const cap = file.startsWith("aspect-") ? 16000 : 12000;
      assert.ok(statSync(join(ROOT, `public/games/frontier/${file}.webp`)).size <= cap, `Expected ${file} to stay under ${cap} bytes`);
    }
    if (files.length > 1) {
      const grid = html.slice(html.lastIndexOf("<div", pictures[0]), pictures[0]);
      assert.match(grid, /aria-hidden="true"/, `Expected the ${title} pictures hidden from assistive tech`);
      assert.match(grid, /grid-cols-2/, `Expected the ${title} pictures in two columns`);
      assert.match(grid, /h-16 w-16/, `Expected the ${title} pictures in the 64 px icon box`);
      assert.match(grid, /sm:h-20 sm:w-20/, `Expected the ${title} pictures in the 80 px icon box`);
    }
  }
});

test("Other games keep their own status on the same surfaces", () => {
  assert.ok(shownText(card(homeGames(), "article", "Realms: Eternum")).includes("development"));
  assert.ok(shownText(card(gamesDirectory(), "button", "Realms: Eternum")).includes("development"));
  assert.ok(shownText(card(homeGames(), "article", "zKube")).includes("Live"));
});

// A card's status chips: what each says and its background classes.
function chips(html) {
  return [...html.matchAll(/<span class="([^"]*rounded-full border[^"]*)">(?:<span[^>]*><\/span>)?([^<]+)/g)].map(
    ([, classes, text]) => [decode(text).trim(), classes.split(/\s+/).filter((name) => name.startsWith("bg-"))]
  );
}

test("Every status chip on /games sits on the solid ground, whatever art is behind it", () => {
  const SOLID = ["bg-black/80"];
  const expected = (...texts) => texts.map((text) => [text, SOLID]);
  const today = gamesDirectory();
  const before = gamesDirectory(notLive.games);

  assert.deepEqual(chips(card(today, "button", "Realms: Eternum")), expected("development"));
  assert.deepEqual(chips(card(today, "button", "Realms: Blitz")), expected("mainnet"));
  assert.deepEqual(chips(card(today, "button", "zKube")), expected("Live", "mainnet"));
  assert.deepEqual(chips(gamesFeature()), expected(FRONTIER_LABEL));
  assert.deepEqual(chips(card(before, "button", "Realms: Eternum")), expected("testnet"));
  assert.deepEqual(chips(between(before, "Featured Game", 'class="grid grid-cols-1 gap-5 md:grid-cols-2')), expected(FRONTIER_LABEL));
  assert.deepEqual(chips(today).filter(([, ground]) => ground.join() !== SOLID.join()), []);
});

test("Other studios' games stay in the data", () => {
  const slugs = games.map((game) => game.slug);

  for (const slug of [
    "loot-survivor",
    "zkube",
    "pistols-at-dawn",
    "dark-shuffle",
    "blob-arena",
    "rising-revenant",
  ]) {
    assert.ok(slugs.includes(slug), `Expected ${slug} to stay in games.ts`);
  }
});

test("Product pages do not present AI agents as live", () => {
  for (const path of [
    "src/routes/index.tsx",
    "src/routes/games/index.tsx",
    "src/data/games.ts",
    "src/components/layout/TopBar.tsx",
    "src/components/sections/IntroSection.tsx",
    "src/components/sections/EcosystemAtlasSection.tsx",
  ]) {
    assert.doesNotMatch(
      read(path),
      /\bAI agents?\b|humans and (their )?agents|Agent-Permissive|Agent Game|"agent-native"/i,
      `Expected no live agent claim in ${path}`
    );
  }
});

test("Home game cards never dim a game", () => {
  const atlas = read("src/components/sections/EcosystemAtlasSection.tsx");

  assert.doesNotMatch(homeGames(), /Coming Soon/);
  for (const title of ["Realms: Blitz", "Realms: Eternum", "Loot Survivor", "zKube"]) {
    const articleClass = card(homeGames(), "article", title).match(/class="([^"]*)"/)[1];
    assert.doesNotMatch(articleClass, /opacity-\d/);
  }
  assert.match(atlas.match(/<motion\.article[\s\S]*?>/)[0], /animate=\{\{ opacity: 1, y: 0 \}\}/);
});

test("Home game card links keep a touch-sized target", () => {
  const links = [...homeGames().matchAll(/<a\b[^>]*class="([^"]*)"[^>]*>(Play Now|Details)/g)];

  // Every card has Details, and live games add Play Now.
  assert.ok(links.length >= 4, `Expected a link on every card, found ${links.length}`);
  for (const [, className] of links) {
    assert.match(className, /(^|\s)min-h-11(\s|$)/);
  }
});

test("The hero has two actions and a still gold title", () => {
  const hero = between(pages.home, 'id="hero"', 'id="games"');
  const actions = [...hero.matchAll(/<a\b[^>]*>([^<]+)<\/a>/g)].map(([, text]) => text.trim());
  const title = hero.match(/<h1\b[^>]*class="([^"]*)"[^>]*>([^<]*)<\/h1>/);

  assert.deepEqual(actions, ["Explore Games", "Stake veLORDS"]);
  assert.equal(title[2], "The New Frontier of Gaming");
  assert.ok(title[1].split(/\s+/).includes("text-[#F3D08A]"));
  assert.doesNotMatch(read("src/index.css"), /hero-shimmer|hero-title-shimmer/);
});

test("The hero counts the Realms games", () => {
  const hero = between(pages.home, 'id="hero"', 'id="games"');

  assert.match(hero, />Realms Games<\/[a-z0-9]+>\s*<[a-z0-9]+\b[^>]*>3</);
});

test("The footer does not call the ecosystem autonomous", () => {
  assert.doesNotMatch(read("src/components/sections/FooterSection.tsx"), /autonomous/i);
});

test("Frontier has its season label and is live", () => {
  const [frontier] = pickGames(["frontier"]);

  assert.equal(frontier.statusLabel, FRONTIER_LABEL);
  assert.equal(frontier.status, undefined);
  assert.equal(frontier.isLive, true);
  assert.equal(frontier.links.homepage, "https://play.realms.party");
});

test("Hiding the Live stamp on Frontier and Blitz keeps both live, and Live Games counts only the stamps shown", () => {
  const [frontier, blitz] = pickGames(["frontier", "blitz"]);
  const listed = pickGames(["frontier", "blitz", "realms-eternum", "loot-survivor", "zkube", "pistols-at-dawn"]);
  const count = between(gamesDirectory(), "Live Games</p>", "</article>").match(/>(\d+)</)[1];

  assert.equal(frontier.isLive && blitz.isLive, true);
  assert.deepEqual(games.filter((game) => game.hideLiveStamp).map((game) => game.slug), ["blitz", "frontier"]);
  assert.equal(count, String(listed.filter(showsLiveStamp).length));
  assert.equal(count, "2");
});

test("Only Frontier has a status label, and other games keep their status", () => {
  for (const game of games.filter((entry) => entry.slug !== "frontier")) {
    assert.equal(game.statusLabel, undefined);
    assert.equal(gameStatusText(game), game.status);
  }
});

test("The hero states the approved position, and only Frontier's season label names a year after 2026", () => {
  const hero = between(pages.home, 'id="hero"', 'id="games"');
  const laterYear = /\b20(2[7-9]|[3-9]\d)\b/;

  assert.ok(
    decode(hero).includes(
      ">The AI era is here and fundamentally changing gaming as we know it. The Realms ecosystem is building for the new age, one where AI and humans can build, strategize, collaborate, and compete. Together. Onchain. Forever.</p>"
    ),
    "Expected the approved paragraph in the hero"
  );
  const labelCount = { home: 1, games: 1, frontier: 2 };
  for (const [name, html] of Object.entries(pages)) {
    const parts = html.split(`>${FRONTIER_LABEL}<`);
    assert.equal(parts.length - 1, labelCount[name] ?? 0, `Unexpected count of Frontier's label on ${name}`);
    assert.doesNotMatch(parts.join("><"), laterYear, `Expected no later year on ${name} outside the label`);
  }
  // A string pattern replaces one match, so the label is exempt once, where Frontier sets it.
  assert.doesNotMatch(read("src/data/games.ts").replace(`statusLabel: "${FRONTIER_LABEL}"`, ""), laterYear, "Expected no later year in games.ts outside the label");
  assert.doesNotMatch(read("src/components/game/FrontierGuide.tsx"), laterYear, "Expected no later year in FrontierGuide.tsx");
});

test("Every header shows the lettered Realms mark at 64 px, scrolled or not, and the old crown and blurb stay gone", () => {
  const crown = /rw-logo|RealmsWorld\.svg/;
  const attr = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
  const marks = (html) => [...html.matchAll(/<img\b[^>]*>/g)].map(([tag]) => [attr(tag, "src"), attr(tag, "width"), attr(tag, "height")]);
  const lettered = ["/brand/realms-lettered-gold.png", "64", "59"];
  const globe = ["/brand/realms-contour-gold.png", "64", "65"];

  for (const name of ["home", "games", "frontier", "blitz", "eternum", "scroll"]) {
    const html = pages[name];
    const header = between(html, "<header", "</header>");
    assert.deepEqual(marks(header), [lettered], `Expected only the lettered mark, 64 px wide, in the header of ${name}`);
    const [img] = header.match(/<img\b[^>]*>/);
    assert.deepEqual(attr(img, "class").split(/\s+/).sort(), ["h-auto", "w-16"], `Expected the header mark on ${name} drawn 64 px wide`);
    assert.equal(attr(img, "alt"), "Realms");
    assert.doesNotMatch(html, crown, `Expected no old crown on ${name}`);
    assert.ok(!decode(html).includes("The Realms gaming ecosystem is focused"), `Expected no old blurb on ${name}`);
  }

  // The pages above render at the top. Scrolling changes the header only through isScrolled, which the mark never reads.
  const homeButton = between(read("src/components/layout/TopBar.tsx"), 'aria-label="Go to homepage"', "</button>");
  assert.equal(homeButton.match(/<img\b/g).length, 1);
  assert.doesNotMatch(homeButton, /isScrolled/, "Expected the header mark to stay the same once scrolled");

  const footer = read("src/components/sections/FooterSection.tsx");
  assert.match(footer, /src="\/brand\/realms-contour-gold\.png"\s+alt="Realms"/);
  assert.doesNotMatch(footer, crown);

  const lore = read("src/components/lore/history-of-lost-worlds.html");
  const loreCss = read("src/components/lore/history-of-lost-worlds.css");
  assert.deepEqual(marks(between(lore, "<header", "</header>")), [lettered]);
  assert.deepEqual(marks(between(lore, "<footer>", "</footer>")), [globe]);
  assert.deepEqual([...loreCss.matchAll(/\.wordmark[^{]*\bimg[^{]*\{([^}]*)\}/g)].map(([, rule]) => rule.match(/width:\s*([^;]+)/)?.[1]).filter(Boolean), ["64px"]);
  assert.doesNotMatch(loreCss, /\.topbar\.[\w-]/, "Expected the lore header to have no scrolled state");
  assert.doesNotMatch(read("src/components/lore/HistoryOfLostWorlds.tsx"), /header\?*\.classList/, "Expected the lore header to stay the same once scrolled");
  assert.doesNotMatch(lore, crown);

  const index = read("index.html");
  assert.deepEqual(
    [...index.matchAll(/<link rel="icon"[^>]*href="([^"]+)"/g)].map(([, href]) => href),
    ["/favicon-32x32.png", "/favicon-16x16.png"]
  );
  assert.doesNotMatch(index, crown);
  assert.equal(existsSync(join(ROOT, "public/rw-logo.svg")), false);
});

test("The home page has no hex section", () => {
  assert.doesNotMatch(pages.home, /id="hex-explorer"|Interactive hex grid explorer|Skip interactive section|<canvas/);
  assert.equal(existsSync(join(ROOT, "src/components/hex-explorer")), false);
  assert.match(pages.home, /id="hero"[\s\S]*id="games"/);
});

function scrollFeature(html) {
  return between(html, "scroll-codex-feature", "scroll-codex-feed");
}

test("/scroll shows the newest lore entry as a feature with its art, alt text and link", () => {
  const feature = scrollFeature(pages.scroll);
  const images = feature.match(/<img\b[^>]*>/g);
  assert.equal(images.length, 1);
  assert.match(images[0], /src="\/lore\/history-of-lost-worlds\/lost-worlds-feature\.webp"/);
  assert.match(
    decode(images[0]),
    /alt="A cloaked figure on a ridge of black basalt reaches toward a dark orb wrapped in blue and orange lightning, beneath falling shards of rock\."/
  );
  const link = pages.scroll.slice(pages.scroll.lastIndexOf("<a ", pages.scroll.indexOf("scroll-codex-feature")));
  assert.match(link.match(/^<a\b[^>]*>/)[0], /href="\/scroll\/history-of-lost-worlds"/);
  assert.ok(shownText(feature).includes("A History of Lost Worlds"));
  assert.ok(existsSync(join(ROOT, "public/lore/history-of-lost-worlds/lost-worlds-feature.webp")));
});

test("/scroll's feature art keeps the post's title first and stays out of the feed", () => {
  const feature = scrollFeature(pages.scroll);
  assert.ok(feature.indexOf("<h2") < feature.indexOf("<img"), "Expected the link to read its title before the alt text");
  assert.doesNotMatch(pages.scroll.slice(pages.scroll.indexOf("scroll-codex-feed")), /lost-worlds-feature\.webp/);
});

test("A newer post with no feature art takes the slot with no image", () => {
  const feature = scrollFeature(pages.scrollPlain);
  assert.ok(shownText(feature).includes("A Newer Dispatch"));
  assert.doesNotMatch(feature, /<img\b/);
  assert.doesNotMatch(pages.scrollPlain, /lost-worlds-feature\.webp/);
});

test("A post cannot set feature art without alt text", async () => {
  const root = mkdtempSync(join(tmpdir(), "scroll-feature-"));
  try {
    mkdirSync(join(root, "content/scroll"), { recursive: true });
    const post = (extra) => `---\ntitle: "T"\nexcerpt: "E"\ndate: "2026-01-01"\ntype: "lore"\nauthor: "A"\ntags: []\npublished: true\n${extra}---\nBody\n`;
    writeFileSync(join(root, "content/scroll/2026-01-01-a.md"), post('featureImage: "/a.webp"\n'));
    await assert.rejects(generate(root), /featureImage needs featureImageAlt/);
    writeFileSync(join(root, "content/scroll/2026-01-01-a.md"), post('featureImage: "/a.webp"\nfeatureImageAlt: "An a"\n'));
    await generate(root);
    assert.match(readFileSync(join(root, "src/generated/scroll-posts.ts"), "utf8"), /"featureImageAlt": "An a"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/scroll does not list the taken-down post", () => {
  assert.ok(shownText(pages.scroll).includes("The Infrastructure Stack Powering Autonomous Worlds"));
  assert.doesNotMatch(pages.scroll, /eternum-agent-first-design|Agents First|built for them/);
});

test("The taken-down post's old address redirects to /scroll", () => {
  assert.equal(takenDownRoute.redirect?.options.href, "/scroll");
  assert.equal(takenDownRoute.statusCode, 301);
  assert.deepEqual(
    JSON.parse(read("vercel.json")).redirects.find((entry) => entry.source === `/scroll/${TAKEN_DOWN_SLUG}`),
    { source: `/scroll/${TAKEN_DOWN_SLUG}`, destination: "/scroll", permanent: true }
  );
});

test("The taken-down post is not in what the site ships", () => {
  assert.equal(existsSync(join(ROOT, `content/scroll/2026-02-12-${TAKEN_DOWN_SLUG}.md`)), false);
  assert.doesNotMatch(read("src/generated/scroll-posts.ts"), /eternum-agent-first-design|Agents First|built for them/);
  assert.doesNotMatch(read("public/sitemap.xml"), /eternum-agent-first-design/);
});

test("The economics section keeps the flywheel and staking block, with no token supply panel", () => {
  const text = shownText(pages.economics);
  assert.ok(text.includes("$LORDS Token"));
  assert.equal(text.includes("TREASURY"), false);
  // Without the wrap, the two buttons run 41 px past a 390 px screen.
  assert.match(pages.economics, /class="flex flex-wrap shrink-0 gap-3"/);
  assert.ok(text.includes("Stake LORDS"));
  assert.ok(text.includes("Lock LORDS as veLORDS"));
  assert.ok(text.includes("veLORDS holders receive a share of the fees the games earn."));
  assert.ok(text.includes("LORDS Price") && text.includes("Total Value Locked"));
  for (const line of [
    "The flywheel is how the games and the token are designed to feed each other.",
    "Players take part in the games",
    "The games earn fees",
    "LORDS locked as veLORDS",
    "A stronger ecosystem draws more players",
    "The loop repeats",
  ]) {
    assert.ok(text.includes(line), `Expected the flywheel to say "${line}"`);
  }
  assert.match(pages.economics, /<svg/);
  for (const gone of ["TOKEN SUPPLY", "Total Supply", "Circulating", "Freely liquid"]) {
    assert.equal(text.includes(gone), false, `Expected no "${gone}"`);
  }
});

// What a visitor reads: text nodes, plus alt text, labels and page metadata. Links and art paths are not words.
function readableWords(html) {
  const attributes = [...html.matchAll(/\b(?:alt|title|aria-label|content)="([^"]*)"/g)].map(([, value]) => decode(value));
  return [...shownText(html), ...attributes];
}

const VISITOR_PAGES = ["home", "economics", "games", "frontier", "blitz", "eternum", "scroll"];

test("No page shows an APY, a yield or a reward rate, and the hero lists no APY tile", () => {
  for (const name of VISITOR_PAGES) {
    const words = readableWords(pages[name]).join(" ");
    assert.doesNotMatch(words, /\bAPY\b|\byield|staking rewards|weekly rewards|%\*/i, `Expected no return figure on ${name}`);
  }
  const hero = between(pages.home, 'id="hero"', 'id="games"');
  assert.deepEqual(
    shownText(hero).filter((text) => ["Realms Games", "LORDS Price", "Staking APY"].includes(text)),
    ["Realms Games", "LORDS Price"]
  );
});

// A link or file path stays as written. Any other lowercase "realm", wherever it sits in a sentence, is a word.
const NOT_A_WORD = /^(?:[a-z]+:\/\/\S+|(?:[a-z0-9-]+\.)*realms\.(?:world|party)(?:\/\S*)?|(?:\/[\w-]+)+(?:\.\w+)?)$/;

function lowercaseRealms(text) {
  return text.split(/\s+/).filter((token) => /\brealms?\b/.test(token) && !NOT_A_WORD.test(token));
}

function stringsIn(value) {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : [];
}

test("Realm is capitalized in everything these pages show", () => {
  for (const name of VISITOR_PAGES) {
    // A post's tag is an identifier, shown as "#realms" beside "#lore" and "#loot".
    const html = pages[name].replace(/#<!-- -->realms</g, "#<");
    for (const words of readableWords(html)) {
      assert.deepEqual(lowercaseRealms(words), [], `Expected a capital Realm on ${name}: "${words}"`);
    }
  }
  // Not every game is listed on /games, but each has its own page.
  for (const { slug, ...game } of games) {
    for (const words of stringsIn(game)) {
      assert.deepEqual(lowercaseRealms(words), [], `Expected a capital Realm in ${slug}: "${words}"`);
    }
  }
  assert.ok(shownText(pages.frontier).includes("The mist forgets. Your Realm remembers."));
});

test("Visitor copy uses American spelling", () => {
  const british =
    /\b(maximise|honour|defence|offence|civilisation|travellers?|centres|stabilised|destabilise|towards|outwards|colour|favour|grey|whilst|amongst|cancelled)\b/i;
  for (const name of VISITOR_PAGES) {
    for (const words of readableWords(pages[name])) {
      assert.doesNotMatch(words, british, `Expected American spelling on ${name}: "${words}"`);
    }
  }
  for (const path of ["src/components/lore/history-of-lost-worlds.html", "src/routes/terms.tsx", "src/data/games.ts"]) {
    assert.doesNotMatch(read(path), british, `Expected American spelling in ${path}`);
  }
});

test("The home and games descriptions call only Blitz and Eternum AI-native, and titles use a bar", () => {
  for (const [path, title, description] of [
    [
      "src/routes/index.tsx",
      "Realms.World | Blitz, Frontier, and Eternum",
      "Blitz and Eternum are AI-native onchain games, Frontier is a free-to-play roguelite strategy game, and $LORDS is the token of their ecosystem.",
    ],
    [
      "src/routes/games/index.tsx",
      "Realms.World | Games",
      "Blitz and Eternum, the AI-native onchain games of Realms, plus Frontier and games from other studios in the ecosystem.",
    ],
  ]) {
    const source = read(path);
    assert.ok(source.includes(`title: "${title}"`), `Expected the title ${title} in ${path}`);
    assert.ok(source.includes(`"${description}"`), `Expected the description in ${path}`);
  }
});

test("The site is named Realms.World in every tracked source, handler, content and public text file", () => {
  const exceptions = new Map([
    ["src/routes/terms.tsx", "legal page, left as written until the legal copy is reviewed"],
    ["src/routes/privacy.tsx", "legal page, left as written until the legal copy is reviewed"],
    ["src/data/games/realms-eternum.mdoc", "names the game world, not the site"],
  ]);
  const tracked = execFileSync(
    "git",
    ["ls-files", "-z", "--", "src", "api", "content", "index.html", "public/*.html", "public/*.json", "public/*.xml", "public/*.txt"],
    { cwd: ROOT, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  for (const path of [
    "api/og.tsx",
    "index.html",
    "src/routes/__root.tsx",
    "src/components/sections/FooterSection.tsx",
    "public/robots.txt",
  ]) {
    assert.ok(tracked.includes(path), `Expected the scan to include ${path}`);
  }
  assert.ok(
    tracked.some((path) => /^content\/scroll\/.+\.md$/.test(path)),
    "Expected the scan to include a content/scroll post",
  );
  for (const path of exceptions.keys()) {
    assert.ok(tracked.includes(path), `Expected the exception ${path} to be tracked`);
  }
  for (const path of tracked) {
    if (exceptions.has(path)) continue;
    assert.doesNotMatch(read(path), /Realms World/, `Expected ${path} to say Realms.World`);
  }
});
