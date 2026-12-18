# trc-mcp

Remote [MCP](https://modelcontextprotocol.io/) server for the **Transparency Certificate** directory. A thin, stateless, read-only wrapper over the public directory REST API, deployed as a Cloudflare Worker (Streamable HTTP transport, no auth, no Durable Objects).

**Live at `https://mcp.transparencycertified.com/mcp`**

```bash
claude mcp add --transport http trc-directory https://mcp.transparencycertified.com/mcp
```

## Tools

| Tool                | Wraps                        | Description                                                                                                                                                                             |
| ------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_businesses` | `GET /api/v1/businesses`     | Search businesses by text, category, category group, location, status, rating, review count or certification date, with a choice of sort order (paginated)                               |
| `list_categories`   | `GET /api/v1/categories`     | Category names for the `category` filter, with their group and number of businesses (paginated)                                                                                         |
| `get_business`      | `GET /api/v1/businesses/:id` | Full public record of one business, incl. the `certification` block (audit rationale + scope statement), or an `audit` block for a business that passed the audit but is not certified |

Tools return the API's JSON unchanged, and their arguments have the API's parameter names. When `search_businesses` finds nothing, a second text block after the JSON can say what to check before answering that there are none, such as another spelling of the city. See the [API docs](https://transparencycertified.com/docs/api) for the fields.

Only certified businesses are returned unless the caller sets `include_passed` (or `status: "passed"` in a search). A `passed` business passed the review audit, but its owner has not completed certification: it is **not certified**.

The API ignores unknown parameters, unknown category groups and values outside a fixed option list (e.g. `rating=4.7`), which returns a list without that filter. The tools return an error instead. A category, city, state or ZIP that matches nothing returns an empty list, as in the API.

## Endpoints

| Path                                | Purpose                                   |
| ----------------------------------- | ----------------------------------------- |
| `/mcp`                              | MCP endpoint (Streamable HTTP)            |
| `/.well-known/mcp/server-card.json` | MCP Server Card (SEP-1649 draft)          |
| `/`                                 | Human/agent-readable pointer to the above |

## Development

```bash
npm install
npm run dev        # wrangler dev → http://localhost:8787/mcp
npm run typecheck
npm test           # compares every tool with the live API; needs Node 22.18 or newer
```

`npm test` runs the worker in-process. Set `API_BASE` to compare with another API, or `MCP_URL` to test a running worker, e.g. after a deploy:

```bash
MCP_URL=https://mcp.transparencycertified.com/mcp npm test
```

Note: `wrangler dev` fails when this folder is nested inside the main app checkout (it walks up and finds the main app's `.wrangler/deploy/config.json`). Run it from a standalone checkout, or copy the folder outside the main repo.

`.dev.vars` (gitignored) can override `API_BASE` for local development — e.g. `API_BASE=http://trc-astro:4321` to hit the local directory API instead of production.

Quick smoke test:

```bash
curl -s http://localhost:8787/mcp -X POST \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

Or connect Claude Code directly:

```bash
claude mcp add --transport http trc-directory http://localhost:8787/mcp
```

## Deploy

```bash
npm run deploy
```

`API_BASE` (the public directory origin the tools call) is set in `wrangler.toml` `[vars]` and points at the production domain.

The custom domain `mcp.transparencycertified.com` is attached in the Cloudflare dashboard (worker → Settings → Domains & Routes) and declared in `wrangler.toml` `routes`.

## Server Card on the main site

For agent discovery, the main site should serve `/.well-known/mcp/server-card.json` with the same JSON this worker serves, with `transport.endpoint` set to the deployed `/mcp` URL. See `src/index.ts` for the card shape.

Note: the Server Card schema (SEP-1649) is still a draft — see <https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2127>.
