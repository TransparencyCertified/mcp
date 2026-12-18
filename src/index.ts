import { Hono } from 'hono';
import { StreamableHTTPTransport } from '@hono/mcp';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

type Bindings = { API_BASE: string };

const SERVER_NAME = 'transparency-certificate-directory';
const SERVER_VERSION = '0.3.0';
const SERVER_TITLE = 'Transparency Certificate Directory';
const SERVER_DESCRIPTION =
  'Search and look up businesses certified under the Transparency Certificate program — ' +
  'businesses publicly committed to authentic, unmanipulated customer reviews.';

function textResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}

// The first block stays exactly what the API returned; notes go in a second one.
function listResult(data: unknown, notes: string[]) {
  const result = textResult(data);
  if (notes.length) result.content.push({ type: 'text', text: notes.join(' ') });
  return result;
}

function errorResult(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

type Params = Record<string, string | number | boolean | undefined>;

function apiUrl(apiBase: string, path: string, params: Params) {
  const url = new URL(path, apiBase);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  return url;
}

// The API explains a failure in its JSON body; an edge error page has no JSON.
async function apiError(res: Response) {
  const body = (await res.json().catch(() => null)) as { error?: string; retry_after?: number } | null;
  if (res.status === 429 && body?.retry_after) {
    return errorResult(`Directory API rate limit reached. Try again in ${body.retry_after} seconds.`);
  }
  return errorResult(`Directory API returned ${res.status}${body?.error ? `: ${body.error}` : ''}`);
}

// The API ignores group names it doesn't know, which would return businesses
// from every group. The search_url of a list only carries the groups it applied.
function unknownGroups(groups: string, searchUrl: string) {
  const applied = new URL(searchUrl).searchParams.get('groups')?.split(',') ?? [];
  return groups
    .split(',')
    .map((group) => group.trim())
    .filter((group) => group && !applied.includes(group));
}

// The `group` values the API has today. Unknown groups are still detected from the
// API's answer, so a new group works before it is added here.
const GROUPS =
  'Agriculture; Arts & Culture; Automotive & Vehicles; Beauty & Personal Care; Business & Professional ' +
  'Services; Education; Entertainment & Recreation; Financial Services; Fitness & Sports; Food & Beverage ' +
  'Production; Government & Public Services; Healthcare; Home Services; Hospitality & Travel; Legal ' +
  'Services; Manufacturing & Industrial Services; Other; Personal Services; Pets & Animals; Real Estate; ' +
  'Religious Organization; Restaurants & Bars; Retail; Social & Community Services; Transportation & Logistics';

// An empty list says nothing about why it is empty, and clients answer "there are none".
function emptyNotes(params: Params) {
  const notes: string[] = [];
  if (params.category) {
    notes.push(
      'Category names must match exactly, and one that does not exist finds nothing: check the name with ' +
        'list_categories and include_passed: true before saying there are none.'
    );
  }
  if (params.city || params.metro) {
    notes.push(
      'City names must match the spelling in the directory, which may be another one (for example "Saint", ' +
        '"St." and "St" are different cities to it): unless you have seen results for this city, try the ' +
        'other spellings before saying there are none.'
    );
  }
  const wantsPassed = params.status ? params.status === 'passed' : params.include_passed; // status wins in the API
  if (wantsPassed && params.certifiedWithin) {
    notes.push('certifiedWithin only matches certified businesses: to find passed ones, search again without it.');
  }
  if (!wantsPassed && !params.certifiedWithin) {
    notes.push(
      'No certified business matches. Before you answer, run this search again with include_passed: true ' +
        `${params.status ? 'and without status ' : ''}to see whether some passed the audit without being ` +
        'certified, and describe those as passed, not certified.'
    );
  }
  return notes;
}

const includePassed = z
  .boolean()
  .optional()
  .describe(
    'Also include businesses that passed the review audit but whose owner has not completed ' +
      'certification (default false)'
  );

// Zod's own error for a list of numbers doesn't say which ones are allowed.
const allowed = (values: string) => ({ errorMap: () => ({ message: `Use ${values}` }) });

function buildServer(apiBase: string) {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        `${SERVER_DESCRIPTION} Use search_businesses to find businesses by text, category, ` +
        'location, rating or review count, list_categories to look up exact category and group ' +
        'names, and get_business for the full record. Only certified businesses are returned ' +
        'unless you ask for passed ones. A business with status "passed" passed the review audit, ' +
        'but its owner has not completed certification (confirming the business details and ' +
        'committing to honest review practices). That is not a sign of a problem, but never ' +
        "present it as certified. When showing results to people, link to each business's `url` " +
        "and the list's `search_url`, never to an /api/v1 URL. All data is public and read-only.",
    }
  );

  // Input schemas are strict: a dropped argument would return an unfiltered
  // list that looks filtered.
  server.registerTool(
    'search_businesses',
    {
      title: 'Search businesses',
      annotations: { readOnlyHint: true },
      description:
        'Search the Transparency Certificate directory of US and Canadian businesses. Returns a ' +
        'paginated list with address, rating, certificate details and `last_monitored`/`updated_at` ' +
        'timestamps. Filters combine with AND, except that `category` and `groups` match either ' +
        'one. Only certified businesses are returned unless you set `include_passed` or `status`. ' +
        'To look a business up by name, set `include_passed` from the start: one listed as passed ' +
        'is otherwise missing without notice. If nothing is found, search again with it before ' +
        'saying so. "passed" means it passed the review audit but is not certified: check each ' +
        "`status`. `q` can match on only some of its words, so check that a result's `name` and " +
        '`address` are the business you were asked about: branches of a chain share a name, not a ' +
        "status. Link people to each business's `url` and to `search_url` for the whole list, not " +
        "to /api/v1 URLs. With `q`, that page may read words as filters or narrow to the visitor's " +
        'area, so its list can differ.',
      inputSchema: z
        .object({
          q: z
            .string()
            .max(200)
            .optional()
            .describe(
              'Fuzzy text search on business name, category or city, best for a name. It also returns ' +
                'loose matches, so to count or rank a type of business use `category`. Do not add a ' +
                'place to other words ("plumber NY", "plumber austin"): it is not read as a location, ' +
                'so use `city` and `state`, `metro` or `zip`. A state or province code ("NY", "AB") ' +
                'or city alias ("nyc") works only as the whole query'
            ),
          category: z
            .string()
            .max(500)
            .optional()
            .describe(
              'Exact, case-sensitive category name, or up to 5 separated by commas to match any of ' +
                'them, e.g. "Plumber,Electrician". A name that does not exist matches nothing and is ' +
                'not reported, even next to valid names: look names up with list_categories'
            ),
          groups: z
            .string()
            .max(500)
            .optional()
            .describe(
              'Category groups, for searches broader than one category, e.g. "Home Services" or ' +
                '"Home Services,Legal Services". Case-sensitive. The groups are: ' +
                GROUPS
            ),
          city: z
            .string()
            .max(200)
            .optional()
            .describe(
              'Exact, case-sensitive city name, e.g. "Austin". Add `state`, since cities share names. ' +
                'Spelling must match the directory ("St. Louis" but "St Paul"): if nothing is found, ' +
                'try another spelling, or set `q` to the city and read the `city` of the results. A ' +
                'few businesses have no city or ZIP: to find one by name, retry with only `q`, `state` ' +
                'and `include_passed`'
            ),
          state: z
            .string()
            .length(2)
            .optional()
            .describe('Two-letter US state or Canadian province code, e.g. "CA" or "AB"'),
          zip: z
            .string()
            .max(10)
            .optional()
            .describe(
              '5-digit US ZIP code (without a "-1234" ending) or Canadian postal code, matched ' +
                'exactly: there is no nearby search, so for "near" questions search the city too. ' +
                'The first 3 characters of a Canadian code ("T5L") match that whole area'
            ),
          metro: z
            .string()
            .regex(/^[^,]+, ?[A-Za-z]{2}$/, 'Use "City, ST", e.g. "Austin, TX"')
            .optional()
            .describe(
              'City and state in one value, e.g. "Austin, TX". The city is matched like `city`. ' +
                'Replaces `city` and `state`'
            ),
          status: z
            .enum(['certified', 'passed'])
            .optional()
            .describe(
              'Return only businesses with this status. "passed" returns only businesses that ' +
                'passed the audit but are not certified. For both, leave this out and set `include_passed`'
            ),
          include_passed: includePassed,
          rating: z
            .union([z.literal(4.5), z.literal(4), z.literal(3)], allowed('4.5, 4 or 3'))
            .optional()
            .describe('Minimum average rating'),
          reviews: z
            .union(
              [z.literal(250), z.literal(100), z.literal(50), z.literal(25)],
              allowed('250, 100, 50 or 25')
            )
            .optional()
            .describe('Minimum number of reviews'),
          certifiedWithin: z
            .union([z.literal(30), z.literal(90)], allowed('30 or 90'))
            .optional()
            .describe(
              'Certified within this many days. Never matches passed businesses: for those, sort by ' +
                'recently-passed. Only get_business has the date one passed (`audit.audit_completed_on`)'
            ),
          sort: z
            .enum([
              'relevance',
              'recently-certified',
              'recent-certified-and-passed',
              'recently-passed',
              'longest-certified',
              'most-reviews',
              'highest-rated',
              'az',
              'za',
            ])
            .optional()
            .describe(
              'Result order. Default: relevance when `q` is set (it needs `q`), otherwise ' +
                'recently-certified. With `q`, any other order can put loose matches first. ' +
                'recently-certified lists certified businesses before passed ones, recently-passed ' +
                'lists passed ones first, and recent-certified-and-passed mixes both by date. Sorting ' +
                'does not add passed businesses: set `include_passed` or `status` for that. There is no ' +
                'lowest-first order: for the lowest rated or fewest reviews, read the last page ' +
                '(`totalPages`) of highest-rated or most-reviews, and the one before if it is short. ' +
                'Businesses without a rating come after the lowest rated. az and za stop after 2,000 results'
            ),
          page: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe(
              'Page number (default 1). To read given positions, let the page do the counting: numbers 11 ' +
                'to 15 are page 3 with limit 5'
            ),
          limit: z.number().int().min(1).max(50).optional().describe('Results per page (default 20, max 50)'),
        })
        .strict(),
    },
    async (params) => {
      const res = await fetch(apiUrl(apiBase, '/api/v1/businesses', params));
      if (!res.ok) return apiError(res);
      const list = (await res.json()) as { search_url: string | null; total: number };
      if (params.groups) {
        let searchUrl = list.search_url;
        if (!searchUrl) {
          // Some filters (a city without a state) leave it null: look up the groups alone.
          const lookup = await fetch(apiUrl(apiBase, '/api/v1/businesses', { groups: params.groups, limit: 1 }));
          if (!lookup.ok) return apiError(lookup);
          searchUrl = ((await lookup.json()) as { search_url: string }).search_url;
        }
        const unknown = unknownGroups(params.groups, searchUrl);
        if (unknown.length) {
          return errorResult(`Unknown category group: ${unknown.join(', ')}. The groups are: ${GROUPS}.`);
        }
      }
      return listResult(list, list.total === 0 ? emptyNotes(params) : []);
    }
  );

  server.registerTool(
    'list_categories',
    {
      title: 'List business categories',
      annotations: { readOnlyHint: true },
      description:
        'List the category names for the `category` filter of search_businesses, largest first. ' +
        'Covers only categories with certified businesses, and counts only those, unless you set ' +
        '`include_passed`. Each has its `group` (for the `groups` filter), the number of businesses ' +
        'and a `search_url` to show people. Look a name up here before filtering by category, ' +
        'because only exact names match.',
      inputSchema: z
        .object({
          q: z
            .string()
            .max(200)
            .optional()
            .describe(
              'Part of a category name, in any case. Matches letters only, so use a word stem ' +
                '("plumb" finds "Plumber", "plumbing" does not) and try other names for the trade ' +
                '("attorney" and "law firm", not just "lawyer"). Does not search group names'
            ),
          include_passed: includePassed.describe(
            'Also count businesses that passed the review audit but whose owner has not completed ' +
              'certification, and list the categories that have only those (default false). Use the ' +
              'same value in search_businesses'
          ),
          page: z.number().int().min(1).optional().describe('Page number (default 1)'),
          limit: z.number().int().min(1).max(200).optional().describe('Results per page (default 50, max 200)'),
        })
        .strict(),
    },
    async (params) => {
      const res = await fetch(apiUrl(apiBase, '/api/v1/categories', params));
      if (!res.ok) return apiError(res);
      return textResult(await res.json());
    }
  );

  server.registerTool(
    'get_business',
    {
      title: 'Get a business',
      annotations: { readOnlyHint: true },
      description:
        'Fetch the full public record of one business by its numeric id (as returned by ' +
        'search_businesses). A certified business has its certificate id, certification date and ' +
        'a `certification` block: the machine-readable audit rationale (audit date, review ' +
        'platform, reviews analyzed, authenticity checks passed, and a scope & limitations ' +
        'statement to quote when relaying certification claims). With `include_passed`, a business ' +
        'that passed the audit but is not certified is returned too, with status "passed" and an ' +
        '`audit` block instead: never present it as certified. Link people to its `url`.',
      inputSchema: z
        .object({
          id: z.number().int().positive().describe('Business id from search_businesses results'),
          include_passed: includePassed.describe(
            'Also return the business if it passed the review audit but is not certified (default ' +
              'false). Set it for ids that came from a search with passed businesses'
          ),
        })
        .strict(),
    },
    async ({ id, include_passed }) => {
      const res = await fetch(apiUrl(apiBase, `/api/v1/businesses/${id}`, { include_passed }));
      if (res.status === 404) {
        return errorResult(
          include_passed
            ? `No listed business with id ${id}`
            : `No certified business with id ${id}. Set include_passed to check for one that passed the audit but is not certified.`
        );
      }
      if (!res.ok) return apiError(res);
      return textResult(await res.json());
    }
  );

  return server;
}

const app = new Hono<{ Bindings: Bindings }>();

app.all('/mcp', async (c) => {
  const server = buildServer(c.env.API_BASE);
  const transport = new StreamableHTTPTransport();
  await server.connect(transport);
  // The SDK rejects two kinds of valid-looking calls: one without `arguments`
  // when every argument is optional, and one with null for an unused argument
  // (clients with strict function calling send every argument).
  const { onmessage } = transport;
  transport.onmessage = (message, extra) => {
    if ('method' in message && message.method === 'tools/call' && message.params) {
      const args = (message.params.arguments ??= {}) as Record<string, unknown>;
      for (const key in args) if (args[key] === null) delete args[key];
    }
    onmessage?.(message, extra);
  };
  return transport.handleRequest(c);
});

// MCP Server Card (SEP-1649 draft) — also mirror this file on the main site
// at /.well-known/mcp/server-card.json pointing at this worker's /mcp endpoint.
app.get('/.well-known/mcp/server-card.json', (c) => {
  const endpoint = new URL('/mcp', c.req.url).toString();
  return c.json({
    serverInfo: {
      name: SERVER_NAME,
      title: SERVER_TITLE,
      version: SERVER_VERSION,
      description: SERVER_DESCRIPTION,
    },
    transport: { type: 'streamable-http', endpoint },
    capabilities: { tools: {} },
    authentication: { required: false },
  });
});

app.get('/', (c) =>
  c.json({
    name: SERVER_NAME,
    description: SERVER_DESCRIPTION,
    mcp_endpoint: new URL('/mcp', c.req.url).toString(),
    server_card: new URL('/.well-known/mcp/server-card.json', c.req.url).toString(),
  })
);

export default app;
