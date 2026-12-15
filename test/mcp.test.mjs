// Compares each MCP tool with the directory API for the same query, and checks
// the errors a client sees. Runs the worker in-process against the live API:
//   npm test
//   API_BASE=http://trc-astro:4321 npm test                      (local API)
//   MCP_URL=https://mcp.transparencycertified.com/mcp npm test   (deployed worker)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import app from '../src/index.ts';

const API_BASE = process.env.API_BASE ?? 'https://transparencycertified.com';
const { MCP_URL } = process.env;

async function rpc(method, params, apiBase = API_BASE) {
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  };
  const res = MCP_URL ? await fetch(MCP_URL, init) : await app.request('/mcp', init, { API_BASE: apiBase });
  const event = (await res.text()).split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(event.slice('data: '.length)).result;
}

const callTool = (name, args, apiBase) => rpc('tools/call', { name, arguments: args }, apiBase);

async function callApi(path, params = {}) {
  // The API allows 50 requests per 10 seconds, and each comparison makes two.
  await sleep(400);
  const url = new URL(path, API_BASE);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const res = await fetch(url);
  assert.equal(res.status, 200, `${url} returned ${res.status}`);
  return res.json();
}

async function assertSameAsApi(tool, args, path, params) {
  const expected = await callApi(path, params);
  const result = await callTool(tool, args);
  assert.ok(!result.isError, result.content[0].text);
  const actual = JSON.parse(result.content[0].text);
  assert.deepEqual(actual, expected);
  if (actual.total !== 0) assert.equal(result.content.length, 1, 'only an empty search gets hints');
  return actual;
}

// The API ignores an option it doesn't know, and then the tool and the API agree
// on an unfiltered list. So the rows and the search_url must show the option too.
function assertApplied(search, { data, search_url }) {
  const day = 24 * 60 * 60 * 1000;
  for (const row of data) {
    if (search.rating) assert.ok(Number(row.avg_rating) >= search.rating, `rated ${row.avg_rating}`);
    if (search.reviews) assert.ok(row.review_count >= search.reviews, `${row.review_count} reviews`);
    if (search.city) assert.equal(row.city, search.city);
    if (search.state) assert.equal(row.state, search.state);
    if (search.metro) assert.equal(`${row.city}, ${row.state}`, search.metro);
    if (search.status || !search.include_passed) assert.equal(row.status, search.status ?? 'certified');
    if (search.certifiedWithin) {
      const days = (Date.now() - Date.parse(row.certified_since)) / day;
      assert.ok(days <= search.certifiedWithin + 1, `certified ${days} days ago`);
    }
  }
  const isSorted = {
    'recently-certified': (a, b) => a.certified_since >= b.certified_since,
    'recently-passed': (a, b) => a.status === 'passed' || b.status !== 'passed',
    'longest-certified': (a, b) => a.certified_since <= b.certified_since,
    'most-reviews': (a, b) => a.review_count >= b.review_count,
    'highest-rated': (a, b) => Number(a.avg_rating) >= Number(b.avg_rating),
  }[search.sort];
  if (isSorted) data.slice(1).forEach((row, i) => assert.ok(isSorted(data[i], row), `${row.name} is out of order`));

  const applied = new URL(search_url).searchParams;
  const expected = { ...search, groups: search.groups?.replaceAll(', ', ',') };
  if (search.sort === (search.q ? 'relevance' : 'recently-certified')) delete expected.sort; // the page's default
  for (const option of ['groups', 'metro', 'zip', 'rating', 'reviews', 'certifiedWithin', 'sort']) {
    if (expected[option]) assert.equal(applied.get(option), String(expected[option]), option);
  }
  assert.equal(applied.get('q'), search.q ?? null, 'q');
  assert.equal(applied.get('categories'), search.category ?? null, 'category');
  assert.equal(applied.get('status'), search.status ?? (search.include_passed ? null : 'certified'), 'status');
}

async function assertToolError(tool, args, pattern, apiBase) {
  const result = await callTool(tool, args, apiBase);
  assert.equal(result.isError, true, `expected an error, got ${result.content[0].text.slice(0, 200)}`);
  assert.match(result.content[0].text, pattern);
}

// ── Same output as the API ──

const searches = [
  {},
  { page: 2 },
  { page: 99999 }, // past the end is not an empty search
  { limit: 50 },
  { q: 'joe plumbing' },
  { category: 'Plumber', state: 'CA' },
  { category: 'Plumber,Electrician' },
  { groups: 'Home Services' },
  { groups: 'Restaurants & Bars, Legal Services' },
  { category: 'Dentist', groups: 'Home Services' },
  { city: 'Austin', state: 'TX' },
  { metro: 'Austin, TX' },
  { zip: '78701' },
  { zip: 'T5L' },
  { zip: 'T5L 3C5' },
  { include_passed: true },
  { include_passed: false },
  { status: 'passed' },
  { status: 'certified', include_passed: true },
  { rating: 4.5 },
  { rating: 4 },
  { rating: 3 },
  { reviews: 250 },
  { reviews: 100 },
  { reviews: 50 },
  { reviews: 25 },
  { certifiedWithin: 30 },
  { certifiedWithin: 90 },
  { q: 'plumber', sort: 'relevance' },
  { sort: 'recently-certified' },
  { sort: 'recent-certified-and-passed', include_passed: true },
  { sort: 'recently-passed', include_passed: true },
  { sort: 'longest-certified' },
  { sort: 'most-reviews' },
  { sort: 'highest-rated' },
  { sort: 'az' },
  { sort: 'za' },
  { groups: 'Home Services', state: 'TX', rating: 4.5, reviews: 100, sort: 'most-reviews', include_passed: true },
];
for (const search of searches) {
  test(`search_businesses matches the API for ${JSON.stringify(search)}`, async () =>
    assertApplied(search, await assertSameAsApi('search_businesses', search, '/api/v1/businesses', search)));
}

// An empty search also says what to check before answering "there are none".
const category = 'No such category';
const hints = {
  category: /list_categories and include_passed: true/,
  spelling: /unless you have seen results for this city, try the other spellings/,
  passed: /run this search again with include_passed: true/,
  status: /without status/,
  date: /only matches certified businesses/,
};
for (const [search, expected] of [
  [{ category }, ['category', 'passed']],
  [{ city: 'No Such City', state: 'TX' }, ['spelling', 'passed']],
  [{ metro: 'No Such City, TX' }, ['spelling', 'passed']],
  [{ q: 'zzqxvkjw' }, ['passed']],
  [{ q: 'zzqxvkjw', include_passed: true }, []],
  [{ category, include_passed: true }, ['category']],
  [{ category, status: 'passed' }, ['category']],
  [{ category, status: 'certified' }, ['category', 'passed', 'status']],
  // status wins over include_passed, so this search has not looked at passed businesses either
  [{ category, status: 'certified', include_passed: true }, ['category', 'passed', 'status']],
  // passed businesses have no certification date, so certifiedWithin leaves them out
  [{ category, certifiedWithin: 30 }, ['category']],
  [{ category, certifiedWithin: 30, status: 'passed' }, ['category', 'date']],
  [{ category, certifiedWithin: 30, include_passed: true }, ['category', 'date']],
  [{ category, certifiedWithin: 30, status: 'certified', include_passed: true }, ['category']],
]) {
  test(`an empty search for ${JSON.stringify(search)} hints at: ${expected.join(', ') || 'nothing'}`, async () => {
    const { content } = await callTool('search_businesses', search);
    assert.deepEqual(JSON.parse(content[0].text), await callApi('/api/v1/businesses', search));
    const text = content.slice(1).map((block) => block.text).join();
    assert.deepEqual(Object.keys(hints).filter((hint) => hints[hint].test(text)), expected, text);
  });
}

for (const args of [{}, { q: 'plumb' }, { q: 'plumb', include_passed: true }, { page: 2, limit: 200 }]) {
  test(`list_categories matches the API for ${JSON.stringify(args)}`, async () => {
    const { data } = await assertSameAsApi('list_categories', args, '/api/v1/categories', args);
    for (const { name, search_url } of data) {
      if (args.q) assert.ok(name.toLowerCase().includes(args.q), name);
      assert.equal(new URL(search_url).searchParams.get('status'), args.include_passed ? null : 'certified', name);
    }
  });
}

for (const [tool, path] of [
  ['search_businesses', '/api/v1/businesses'],
  ['list_categories', '/api/v1/categories'],
]) {
  // `arguments` is optional in MCP, and the official client omits it when unset.
  test(`${tool} works without an arguments object`, () => assertSameAsApi(tool, undefined, path));
}

// Clients with strict function calling send null for every option they don't use.
test('null means an option is not set', async () => {
  const unused = { category: null, groups: null, metro: null, status: null, include_passed: null, rating: null, sort: null };
  const { data } = await assertSameAsApi('search_businesses', { q: 'plumber', ...unused }, '/api/v1/businesses', { q: 'plumber' });
  await assertSameAsApi('get_business', { id: data[0].id, include_passed: null }, `/api/v1/businesses/${data[0].id}`);
  await assertToolError('get_business', { id: null }, /Required at id/);
});

test('get_business returns a certified business with its certification block', async () => {
  const { data } = await callApi('/api/v1/businesses', { limit: 1 });
  await assertSameAsApi('get_business', { id: data[0].id }, `/api/v1/businesses/${data[0].id}`);
});

test('get_business returns a passed business only when include_passed is set', async () => {
  const { data } = await callApi('/api/v1/businesses', { status: 'passed', limit: 1 });
  const { id } = data[0];
  await assertToolError('get_business', { id }, /include_passed/);
  await assertSameAsApi('get_business', { id, include_passed: true }, `/api/v1/businesses/${id}`, { include_passed: true });
});

// ── Errors ──

test('get_business reports an id that is not listed at all', () =>
  assertToolError('get_business', { id: 999999999, include_passed: true }, /No listed business with id 999999999/));

for (const [tool, args] of [
  ['search_businesses', { radius: 5 }],
  ['list_categories', { radius: 5 }],
  ['get_business', { id: 1, radius: 5 }],
]) {
  test(`${tool} rejects an argument it does not support`, () => assertToolError(tool, args, /radius/));
}

for (const [args, message] of [
  [{ rating: 4.7 }, /4\.5, 4 or 3 at rating/],
  [{ reviews: 10 }, /250, 100, 50 or 25 at reviews/],
  [{ certifiedWithin: 7 }, /30 or 90 at certifiedWithin/],
  [{ sort: 'newest' }, /'most-reviews'.* at sort/],
  [{ status: 'revoked' }, /'certified' \| 'passed'.* at status/],
  [{ metro: 'Austin, Texas' }, /"City, ST".* at metro/],
  [{ state: 'Texas' }, /2 character.* at state/],
  [{ limit: 51 }, /50 at limit/],
  [{ page: 0 }, /1 at page/],
]) {
  test(`search_businesses rejects ${JSON.stringify(args)} and says what is allowed`, () =>
    assertToolError('search_businesses', args, message));
}

for (const args of [
  { groups: 'home services' },
  { groups: 'Home Services,Nonsense' },
  // city without state has no search_url, so the groups need their own lookup
  { groups: 'Nonsense', city: 'Austin' },
]) {
  test(`search_businesses reports the unknown group in ${JSON.stringify(args)} and lists the groups`, () =>
    assertToolError('search_businesses', args, /Unknown category group: (home services|Nonsense)\. .*Home Services; /));
}

test('search_businesses accepts a known group when the results have no search_url', () => {
  const args = { groups: 'Home Services', city: 'Austin', limit: 3 };
  return assertSameAsApi('search_businesses', args, '/api/v1/businesses', args);
});

test("search_businesses passes on the API's reason for a 400", () =>
  assertToolError('search_businesses', { category: 'A,B,C,D,E,F' }, /400: At most 5 categories/));

// Runs the worker against a fake API that sends these replies in order.
async function withUpstream(replies, run) {
  const server = createServer((_req, res) => {
    const [status, type, body] = replies.shift();
    res.writeHead(status, { 'content-type': type }).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

const upstreamTest = { skip: MCP_URL && 'needs a fake API' };
const rateLimited = [429, 'application/json', '{"error":"rate_limited","retry_after":7}'];

test('a rate limit says how long to wait', upstreamTest, () =>
  withUpstream([rateLimited], (base) => assertToolError('list_categories', {}, /rate limit.*7 seconds/i, base)));

test('a failed group lookup is an error, not a list without the group filter', upstreamTest, () => {
  const list = [200, 'application/json', '{"data":[],"total":84,"page":1,"limit":20,"totalPages":5,"search_url":null}'];
  return withUpstream([list, rateLimited], (base) =>
    assertToolError('search_businesses', { groups: 'Nonsense', city: 'Austin' }, /rate limit.*7 seconds/i, base));
});

for (const tool of ['search_businesses', 'list_categories']) {
  test(`${tool} reports an API failure`, upstreamTest, () =>
    withUpstream([[500, 'application/json', '{"error":"Internal error"}']], (base) =>
      assertToolError(tool, {}, /^Directory API returned 500: Internal error$/, base)));
}

test('an error page that is not JSON still reports its status', upstreamTest, () =>
  withUpstream([[502, 'text/html', '<html>Bad gateway</html>']], (base) =>
    assertToolError('get_business', { id: 1 }, /^Directory API returned 502$/, base)));

// ── What clients are told ──

test('tools/list marks tools read-only, advertises the allowed values and refuses other arguments', async () => {
  const { tools } = await rpc('tools/list', {});
  assert.deepEqual(tools.map((t) => t.name).sort(), ['get_business', 'list_categories', 'search_businesses']);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    // Codex cancels calls to tools without this label when nobody can approve them.
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is not marked read-only`);
  }
  const { properties } = tools.find((t) => t.name === 'search_businesses').inputSchema;
  assert.deepEqual(properties.rating.enum, [4.5, 4, 3]);
  assert.deepEqual(properties.reviews.enum, [250, 100, 50, 25]);
  assert.deepEqual(properties.certifiedWithin.enum, [30, 90]);
  assert.deepEqual(properties.status.enum, ['certified', 'passed']);
});

test('the groups named in the description are the groups the API has', async () => {
  const { tools } = await rpc('tools/list', {});
  const { description } = tools.find((t) => t.name === 'search_businesses').inputSchema.properties.groups;
  const live = new Set();
  for (let page = 1, totalPages = 1; page <= totalPages; page++) {
    const list = await callApi('/api/v1/categories', { include_passed: true, limit: 200, page });
    for (const { group } of list.data) live.add(group);
    totalPages = list.totalPages;
  }
  assert.deepEqual(description.split('The groups are: ')[1]?.split('; '), [...live].sort());
});

test('every place that states the version agrees', async () => {
  const read = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
  const lock = read('package-lock.json');
  const { serverInfo } = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  const { version } = read('package.json');
  assert.equal(serverInfo.version, version);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
});
