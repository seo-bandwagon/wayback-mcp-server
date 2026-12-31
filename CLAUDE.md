# Wayback MCP Server

MCP (Model Context Protocol) server for the Internet Archive's Wayback Machine. Enables Claude to analyze historical webpage snapshots for SEO analysis and content change tracking.

## Table of Contents

- [Project Overview](#project-overview)
- [Quick Start](#quick-start)
- [Architecture](#architecture)
- [Command Line and Skill](#command-line-and-skill)
- [MCP Tools](#mcp-tools)
- [Configuration](#configuration)
- [Code Patterns](#code-patterns)
- [MCP Client Setup](#mcp-client-setup)
- [Troubleshooting](#troubleshooting)
- [Testing](#testing)
- [External APIs](#external-apis)
- [Dependencies](#dependencies)
- [Production Considerations](#production-considerations)

## Project Overview

| Property | Value |
|----------|-------|
| Type | MCP Server (stdio transport) |
| Language | TypeScript (ES modules) |
| Runtime | Node.js >= 20.18.1 |
| Purpose | Historical webpage analysis via Wayback Machine APIs |

## Quick Start

```bash
# Install dependencies
npm install

# Build TypeScript
npm run build

# Run server
npm start

# Watch mode for development
npm run dev
```

## Architecture

### File Structure

```
src/
├── index.ts              # Entry point, MCP server setup
├── cli.ts                # Entry point, command line
├── cli/run.ts            # Commands; options come from the MCP tools' schemas
├── cli/format.ts         # Short text results
├── tools/index.ts        # Tool definitions and handlers
├── types/index.ts        # Zod schemas and TypeScript types
├── api/
│   ├── client.ts         # HTTP client with retry/rate limiting
│   ├── availability.ts   # Availability API wrapper
│   ├── cdx.ts            # CDX Server API (snapshots listing)
│   ├── snapshots.ts      # Page reading: Wayback first, then Common Crawl
│   ├── commoncrawl.ts    # Finds and reads a page in Common Crawl
│   ├── crawl-list.ts     # Crawl list for when Common Crawl's cannot be fetched
│   ├── diff.ts           # Snapshot comparison service
│   ├── research.ts       # Link extraction and domain research
│   ├── site-urls.ts      # URL lists of a site: Wayback, Common Crawl or both
│   ├── domain.ts         # Registration, certificates and first capture of a domain name
│   └── usage.ts          # Report built from the request log
├── cache/cache.ts        # One file per cached entry
└── utils/
    ├── config.ts         # Environment config
    ├── rate-limiter.ts   # Rate limits and block pauses, shared by all sessions
    ├── request-log.ts    # Log of every request and tool call
    ├── html-parser.ts    # Cheerio-based HTML parsing
    ├── surt.ts           # Index key of a URL, as Common Crawl writes it
    ├── warc.ts           # Unpacks one stored page
    ├── date.ts           # Timestamp utilities
    └── errors.ts         # Error handling
```

### Request Flow

1. MCP client sends tool request via stdio
2. Server routes to handler in `tools/index.ts`
3. Input validated against Zod schema in `types/index.ts`
4. Cache checked for existing data
5. If cache miss, `client.get()` takes a rate limit slot, sends the request, logs it and retries if that can help
6. Response parsed, cached, and returned as JSON (`isError` is set on failures)

Every request to the Archive must go through `client.get()` or `client.getCdx()`, every request to Common Crawl through `client.getCrawlRange()` or `client.getCrawlList()`, and every registry or certificate lookup through `client.getRecord()`; that is what keeps limits, block pauses and the log complete.

### Common Crawl Fallback

`SnapshotsApi.read()` is the one place that chooses an archive. With `source: auto` it uses Common Crawl only when the Archive blocks, rate limits, times out or is down; not when it lacks the page or excludes it (HTTP 403). Rules to keep:

- All pages of one call come from the same archive. Two crawlers can be shown different pages, which would look like a change.
- Results give the date of the copy served, its `source`, and `daysFromRequested`.
- `NOT_FOUND` means every crawl that was checked answered. A crawl that did not answer gives another code and is listed in `crawlsFailed`.
- A comparison whose copies come back in the wrong order is an error, never a reversed result.
- When both archives fail, the error is the Archive's, with Common Crawl's in `details.commonCrawl`.
- Pages are found by a binary search of a crawl's `cluster.idx`. Its lookup server (`index.commoncrawl.org`) is used only for the list of crawls: it is overloaded and blocks heavy users.
- `wayback_research_domain` does not use the fallback.

`SiteUrlsApi` does the same for URL lists, with one more choice, `both`. Rules to keep:

- A site's keys follow one another in the index (`com,example)` then `com,example,shop)`), so one search per crawl lists it. At most 5 index blocks (15,000 captures) are read per crawl; more sets `truncated`.
- Crawls are read spread over the years until 45 seconds have passed. Those read are cached for 90 days, so the same call again reads further ones; `crawls` and the note say how many were read.
- `both` keeps Wayback's list as it is and appends what only Common Crawl has, marked `source: commoncrawl`. If Common Crawl fails, Wayback's list is still returned.
- `resumeKey` belongs to the Wayback list, so it never falls back.

## Command Line and Skill

`skills/wayback/` is an agent skill: `SKILL.md` and `scripts/wayback.mjs`, one file with its dependencies built in so the folder can be copied anywhere. `src/cli/run.ts` maps each command to an MCP tool and calls that tool's handler, so limits, cache, log and options are the same.

- After changing anything in `src/`, or the version or a dependency, run `npm run build:skill` and commit the result. A test fails when it is out of date.
- A new tool needs a command in `COMMANDS`; a test checks this too.

## MCP Tools

### 1. `wayback_check_availability`

Check if a URL is archived and get the closest snapshot.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `url` | Yes | URL to check |
| `timestamp` | No | Target date (YYYYMMDDhhmmss or YYYY-MM-DD) |

**Example Output:**
```json
{
  "url": "https://example.com",
  "isArchived": true,
  "closestSnapshot": {
    "url": "https://web.archive.org/web/20231215143022/https://example.com",
    "timestamp": "20231215143022",
    "formattedDate": "2023-12-15",
    "status": "200"
  },
  "archiveOrgUrl": "https://web.archive.org/web/*/https://example.com"
}
```

### 2. `wayback_get_snapshots`

List all archived snapshots with filtering options.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `url` | Yes | URL to search |
| `matchType` | No | exact, prefix, host, domain |
| `from` | No | Start date |
| `to` | No | End date |
| `statusFilter` | No | 200, 2xx, 3xx, 4xx, 5xx, all |
| `collapse` | No | none, daily, monthly, yearly, digest |
| `limit` | No | Max results to return |

### 3. `wayback_get_snapshot_content`

Fetch snapshot content with SEO metadata extraction.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `url` | Yes | URL of snapshot |
| `timestamp` | Yes | Snapshot timestamp |
| `extractMetadata` | No | Extract SEO metadata (default: true) |
| `includeRawHtml` | No | Include raw HTML (default: false) |
| `maxContentLength` | No | Max content chars (default: 50000) |
| `source` | No | auto, wayback, commoncrawl (default: auto) |

**Extracted Metadata:**
- Title, meta description, keywords
- Canonical URL, robots directives
- H1 and H2 headings
- Internal/external links
- Open Graph tags
- JSON-LD structured data
- Word count

### 4. `wayback_compare_snapshots`

Compare two snapshots to identify changes.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `url` | Yes | URL to compare |
| `timestamp1` | Yes | First snapshot timestamp |
| `timestamp2` | Yes | Second snapshot timestamp |
| `compareElements` | No | title, description, headings, content, links, structure, all |
| `showDiff` | No | Show text diff (default: true) |
| `source` | No | auto, wayback, commoncrawl (default: auto) |

### 5. `wayback_bulk_check`

Check multiple URLs for archive availability.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `urls` | Yes | Array of URLs (max 50) |
| `timestamp` | No | Target date for all URLs |
| `includeSnapshotCount` | No | Include total snapshot count per URL |

### 6. `wayback_get_changes_timeline`

Get timeline of content changes for a URL.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `url` | Yes | URL to analyze |
| `from` | No | Start date |
| `to` | No | End date |
| `granularity` | No | daily, weekly, monthly |

### 7. `wayback_analyze_changes`

SEO-focused analysis of changes between two dates.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `url` | Yes | URL to analyze |
| `beforeDate` | Yes | Start date (YYYY-MM-DD) |
| `afterDate` | Yes | End date (YYYY-MM-DD) |
| `source` | No | auto, wayback, commoncrawl (default: auto) |

**SEO Impact Scoring:**
- Title removal: -30 points
- Title addition: +20 points
- Meta description changes: +/-15 points
- H1 removal: -20 points
- Noindex added: -50 points
- Content reduction >30%: -20 points
- Score range: -100 to +100

### 8. `wayback_get_site_urls`, 9. `wayback_extract_links`, 10. `wayback_research_domain`

Options are described in `src/tools/index.ts`.

### 11. `wayback_domain_history`

Registration (RDAP), certificates (crt.sh) and first homepage capture of a domain name.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `domain` | Yes | Domain name; an address works too |

Rules to keep:

- Each source fails by itself: its part becomes `{ error }` and counts in `failedCount`. Only when all three fail is the call an error.
- A 404 from rdap.org itself means the ending has no public lookup (`no_public_lookup`); a 404 from the registry means `not_registered`.
- Registries know only the registered name, so the lookup starts at the last two labels and adds one at a time. Endings such as `co.uk` and `net.au` can answer too, without a registration date; `ENDINGS` lists the ones to skip. Not every registry gives dates (`.au` does not).

### 12. `wayback_usage_report`

What this server sent to the Archive and its other sources, and how they answered. Reads the local log; sends nothing.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `days` | No | How many days back (default: 7, max: 365) |

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `WAYBACK_CACHE_PATH` | `~/.wayback-mcp/cache.json` | Its folder holds the cache, request log and shared limits |

## Code Patterns

### Error Handling

Custom `WaybackApiError` class with structured error codes:

```typescript
throw new WaybackApiError({
  code: ERROR_CODES.NOT_FOUND,
  message: 'URL not found in Wayback Machine',
  details: { status: 404 }
});
```

**Error Codes:**
| Code | Description |
|------|-------------|
| `NOT_FOUND` | URL not in archive |
| `RATE_LIMITED` | Too many requests |
| `BLOCKED` | The Archive refuses this client as suspected bot traffic |
| `ARCHIVED_ERROR` | The capture is itself an error page from the old site |
| `INVALID_INPUT` | An option is missing or has the wrong form |
| `INVALID_TIMESTAMP` | Bad timestamp format |
| `PARSE_ERROR` | The Archive sent an unreadable reply |
| `API_ERROR` | Wayback API error |
| `TIMEOUT` | Request timeout |

### Rate Limiting

Conservative limits respecting archive.org policies:

| Endpoint | Limit | Window |
|----------|-------|--------|
| Availability | 15 req | 1 minute |
| CDX | 10 req | 1 minute |
| Content | 5 req | 1 minute |
| Common Crawl | 1 req | 1 second |
| Domain registries (rdap.org) | 10 req | 1 minute |
| Certificate log (crt.sh) | 5 req | 1 minute |

The limits hold for all sessions on one computer together: every open Claude session runs its own copy of this server, and they share `limits.json`. The limiter waits when a limit is reached.

The Archive publishes no numbers. Its staff gave EDGI's `wayback` client hard limits of 30 index queries and 600 page reads a minute, and said that a 429 should stop everything for 60 seconds; carrying on gets the address blocked.

After an ordinary 429, everything sent to the Archive stops for all sessions for 60 seconds, or longer if `Retry-After` says so. After a `BLOCKED` reply that endpoint is paused for one hour, then one new try is allowed; each further block in a row doubles the pause, up to 24 hours, and an answer resets it.

The User-Agent names the model, which the Archive requires of AI agents. It comes from the `model` option that every tool but the usage report has.

 Common Crawl gets one retry after 5 seconds on HTTP 503 or 429, then a 10-minute pause; HTTP 403 or a refused connection pauses it for 24 hours. This is about the download host; when the list of crawls cannot be fetched, the one shipped in `crawl-list.ts` is used and nothing is paused.

### Request Log

`requests-YYYY-MM.jsonl`, next to the cache, gets one line per request sent (tool, URL, status, outcome, timing, and the Archive's words when it refuses) and one per tool call (how many requests it needed). It stays on the computer. `wayback_usage_report` summarizes it.

### Caching Strategy

TTL-based caching with automatic cleanup:

| Data Type | TTL | Reason |
|-----------|-----|--------|
| Availability | 1 hour | Can change frequently |
| Snapshot list | 24 hours | Historical list stable |
| Snapshot content | 7 days | Archived content immutable |
| Timelines, site URLs | 12 hours | Balance freshness/performance |
| Domain registrations | 24 hours | Expiry and name servers can change |
| Certificates | 7 days | The log is slow, and history only grows |
| Common Crawl's crawl list | 7 days | About one new crawl a month |
| Common Crawl index answers, including "not held" | 90 days | A finished crawl never changes |

### Retry Logic

Exponential backoff with smart retry decisions:
- Max 3 attempts, 60-second timeout each (crt.sh: 90); a timeout is not retried
- Backoff: 2, then 4 seconds, or the reply's `Retry-After` up to 60 seconds
- Blocked or 429 from the Archive: fail immediately and pause (no retry)
- 429 from a domain registry or crt.sh: wait and retry
- 503: Wait and retry
- 404: Fail immediately (no retry)
- 5xx: Retry with backoff

## MCP Client Setup

### Claude Desktop Configuration

Add to your Claude Desktop config file:

**macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "wayback": {
      "command": "node",
      "args": ["/path/to/wayback-mcp-server/dist/index.js"],
      "env": {
        "WAYBACK_CACHE_PATH": "~/.wayback-mcp/cache.json"
      }
    }
  }
}
```

### Using npm Global Install

```bash
npm install -g wayback-mcp-server
```

Then in config:
```json
{
  "mcpServers": {
    "wayback": {
      "command": "wayback-mcp"
    }
  }
}
```

## Troubleshooting

### Common Errors

**URL Not Found**
```
Code: NOT_FOUND
```
- The URL was never archived
- Try broader search with `matchType: 'domain'`
- Check archive.org directly to verify

**Rate Limited**
```
Code: RATE_LIMITED
```
- Nothing is sent to the Archive until the time in the message
- Run `wayback_usage_report` to see how much was sent and what was refused

**Blocked**
```
Code: BLOCKED
```
- Run `wayback_usage_report`: it shows when it began, the reason given and how busy we were before it
- Open the page in a browser; to have the block reviewed, email info@archive.org

**Cache Issues**
- Delete the `cache/` folder in `~/.wayback-mcp/` to reset
- Cache auto-recreates on next run
- Expired entries cleaned on startup

**Network Timeout**
```
Code: TIMEOUT
```
- Check connectivity to archive.org
- Wayback Machine may be under heavy load
- Retry after a few minutes

## Testing

`npm test` builds and runs the tests in `tests/`. They replace `fetch`, so nothing is sent to the Archive.

### Manual Testing

Test tools via MCP client or direct invocation:

```bash
# Build and run
npm run build && npm start

# In another terminal, send JSON-RPC requests via stdio
```

## External APIs

The server uses these Internet Archive endpoints:

| API | Endpoint | Purpose |
|-----|----------|---------|
| Availability | `https://archive.org/wayback/available` | Check if URL archived |
| CDX Server | `https://web.archive.org/cdx/search/cdx` | List snapshots |
| Snapshot | `https://web.archive.org/web/{timestamp}/{url}` | Fetch content |
| Raw Snapshot | `https://web.archive.org/web/{timestamp}id_/{url}` | Fetch without banner |

And these of Common Crawl:

| Data | Endpoint | Purpose |
|------|----------|---------|
| Index and pages | `https://data.commoncrawl.org/` | Find and read a page, by byte range |
| Crawl list | `https://index.commoncrawl.org/collinfo.json` | Dates of the crawls, once a week |

And for domain names:

| Data | Endpoint | Purpose |
|------|----------|---------|
| Registration | `https://rdap.org/domain/{name}` | Redirects to the registry of the name's ending |
| Certificates | `https://crt.sh/?q={name}&output=json` | Certificates issued for a domain and the names under it |

## Dependencies

### Runtime

| Package | Version | Purpose |
|---------|---------|---------|
| `@modelcontextprotocol/sdk` | ^1.0.0 | MCP protocol implementation |
| `cheerio` | ^1.0.0-rc.12 | HTML parsing and DOM querying |
| `diff` | ^5.1.0 | Text diff generation |
| `zod` | ^3.22.4 | Runtime schema validation |

### Development

| Package | Version | Purpose |
|---------|---------|---------|
| `typescript` | ^5.3.3 | TypeScript compiler |
| `@types/node` | ^20.10.0 | Node.js type definitions |
| `@types/diff` | ^5.0.8 | Diff library types |

## Production Considerations

### Strengths

- Built-in retry logic with exponential backoff
- Conservative rate limiting respects archive.org
- Caching reduces redundant API calls
- Type safety via Zod throughout

### Limitations

- Page captures come from the public site, not a documented API, and can be refused
- The log cannot see traffic from browsers, curl or other scripts on the same network
- Single-threaded processing

### Future Enhancements

Consider adding:
- Structured logging (Winston/Pino)
- Health check for monitoring
- Request ID correlation
- Configurable timeouts via env vars
- Async queue for bulk operations
