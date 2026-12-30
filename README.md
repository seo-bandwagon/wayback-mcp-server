# Wayback MCP Server

MCP server for the Internet Archive's Wayback Machine. Enables AI assistants like Claude to analyze historical webpage snapshots for SEO analysis and content change tracking.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## Features

- **Archive Availability Check** - Verify if URLs are archived (with automatic www/non-www variant checking)
- **Snapshot Listing** - Browse all archived versions with filtering
- **Content Extraction** - Fetch snapshots with SEO metadata extraction
- **Snapshot Comparison** - Compare two versions to identify changes
- **Bulk Operations** - Check multiple URLs efficiently
- **Changes Timeline** - Visualize content evolution over time
- **SEO Impact Analysis** - Score changes for SEO impact
- **Site-Wide URL Discovery** - Get all archived URLs for a domain
- **Second Archive** - Reads Common Crawl's copy of a page when the Internet Archive does not serve pages, and says so

## Installation

### Option 1: OpenClaw Skill (Recommended)

If you're using [OpenClaw](https://github.com/openclaw/openclaw), the Wayback skill is available out of the box:

```bash
# The skill is included in the workspace
# Just use it - no installation needed!
```

**Example commands:**
```bash
# Check if a URL is archived
node ~/.openclaw/workspace/skills/wayback/scripts/wayback.js check "https://example.com"

# List snapshots
node ~/.openclaw/workspace/skills/wayback/scripts/wayback.js snapshots "https://example.com" --limit 10

# Compare two points in time
node ~/.openclaw/workspace/skills/wayback/scripts/wayback.js compare "https://example.com" \
  --from 20230101000000 --to 20231231000000
```

### Option 2: Claude Desktop (MCP Server)

Add to your Claude Desktop configuration:

**macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`  
**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "wayback": {
      "command": "node",
      "args": ["/path/to/wayback-mcp-server/dist/index.js"]
    }
  }
}
```

### Option 3: Run from Source

```bash
git clone https://github.com/seo-bandwagon/wayback-mcp-server.git
cd wayback-mcp-server
npm install
npm run build
npm start
```

## Available Tools

| Tool | Description |
|------|-------------|
| `wayback_check_availability` | Check if a URL is archived |
| `wayback_get_snapshots` | List all snapshots with filtering |
| `wayback_get_snapshot_content` | Fetch content with metadata extraction |
| `wayback_compare_snapshots` | Compare two snapshots |
| `wayback_bulk_check` | Check multiple URLs (max 50) |
| `wayback_get_changes_timeline` | Timeline of content changes |
| `wayback_analyze_changes` | SEO-focused change analysis |
| `wayback_get_site_urls` | Get all archived URLs for a domain |
| `wayback_extract_links` | List outbound links on an archived page |
| `wayback_research_domain` | Read a domain's oldest pages and collect links and findings |
| `wayback_usage_report` | Show what was sent to each archive and what was refused |

## Common Crawl as a Second Source

The Internet Archive sometimes refuses page reads from automated tools, or is down. The tools that read pages (`wayback_get_snapshot_content`, `wayback_compare_snapshots`, `wayback_analyze_changes` and `wayback_extract_links`) then read the page from [Common Crawl](https://commoncrawl.org), a separate public archive. Every result names its `source`, the date of the copy and how far that is from the date you asked for.

- Set `source` to `wayback` or `commoncrawl` to use one archive only. The default is `auto`.
- Both versions in a comparison always come from the same archive.
- Common Crawl is a sample of the web since 2013. Many pages and dates are missing, inner pages of small sites most of all.
- A first read takes about 15 seconds, because the page is looked up in the index files one request at a time.
- A page the Archive does not hold, or was asked to leave out, is not looked up in Common Crawl unless you ask for it.
- Use of its data is subject to [Common Crawl's terms](https://commoncrawl.org/terms-of-use).

## Example Usage

### With Claude/OpenClaw

Once configured, you can ask:

- "Check if example.com is in the Wayback Machine"
- "Show me all snapshots of example.com from 2023"
- "Compare the homepage from January vs December 2023"
- "What SEO changes happened on this page between these dates?"
- "What URLs have been archived for example.com?"
- "Find all archived blog posts on moz.com"

### CLI Examples

```bash
# Check availability
node wayback.js check "https://seobandwagon.com"
# Output: available: true, timestamp: 20251209071137

# Get snapshots from 2023
node wayback.js snapshots "https://moz.com" --year 2023 --limit 10

# Get content with SEO metadata
node wayback.js content "https://example.com" --latest

# Compare two versions
node wayback.js compare "https://example.com" --from 20230101000000 --to 20231201000000

# Get all archived URLs for a domain
node wayback.js urls "example.com" --limit 50

# Bulk check multiple URLs
node wayback.js bulk-check "https://a.com" "https://b.com" "https://c.com"
```

## Use Cases

### SEO Analysis
- Track competitor changes over time
- Analyze title/description evolution
- Find removed content
- Monitor redirect implementations

### Content Research
- Find original content before redesigns
- Verify historical claims
- Track pricing changes
- Research topic evolution

### Technical SEO
- Diagnose traffic drops (before/after comparison)
- Find what content used to exist at broken URLs
- Analyze site structure changes

## Configuration

Environment variables (all optional):

| Variable | Default | Description |
|----------|---------|-------------|
| `WAYBACK_CACHE_PATH` | `~/.wayback-mcp/cache.json` | Its folder holds the cache, request log and shared rate limits |

## Rate Limiting

The server implements conservative rate limiting to respect archive.org:

- Availability checks: 15/minute
- CDX queries: 10/minute
- Content fetches: 5/minute
- Common Crawl: 1/second

These hold for all sessions on one computer together. If the Archive blocks the server as suspected bot traffic, that kind of request is paused for an hour instead of being retried. Common Crawl is paused for 10 minutes when it is overloaded, and for 24 hours when it refuses.

## Request Log

Every request, and the archive's answer, is written to `requests-YYYY-MM.jsonl` in the same folder as the cache. The log includes the URLs you look up and never leaves your computer. Ask for `wayback_usage_report` to see how much was sent, what was refused and why, and how busy the server was just before.

## Requirements

- Node.js >= 20.18.1

## Related Projects

- [OpenClaw](https://github.com/openclaw/openclaw) - AI assistant framework with native Wayback skill
- [Model Context Protocol](https://modelcontextprotocol.io) - The protocol this server implements
- [Internet Archive](https://archive.org) - Data source for historical snapshots
- [Common Crawl](https://commoncrawl.org) - Second source for page content

## License

MIT - see [LICENSE](LICENSE)

## Contributing

Contributions welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) first.

---

Built by [SEO Bandwagon](https://seobandwagon.com) | Data provided by the [Internet Archive](https://archive.org)
