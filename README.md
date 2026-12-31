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

### Option 1: Agent Skill

For Claude Code and other agents that read [Agent Skills](https://agentskills.io) and can run commands. The skill is one folder with a self-contained script, so there is nothing to build and no server to configure. Only its short description stays in the agent's context until it is needed, and results are short lines instead of JSON.

```bash
git clone https://github.com/seo-bandwagon/wayback-mcp-server.git
mkdir -p ~/.claude/skills
cp -r wayback-mcp-server/skills/wayback ~/.claude/skills/
```

Then ask as usual, for example "what did example.com say in June 2020?" For other agents, copy the folder to where they look for skills. Use the MCP server below for apps that cannot run commands. The two share their cache, rate limits and request log.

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
| `wayback_domain_history` | When a domain was registered, its past subdomains and its first capture |
| `wayback_usage_report` | Show what was sent to each service and what was refused |

## Common Crawl as a Second Source

The Internet Archive sometimes refuses page reads from automated tools, or is down. The tools that read pages (`wayback_get_snapshot_content`, `wayback_compare_snapshots`, `wayback_analyze_changes` and `wayback_extract_links`) then read the page from [Common Crawl](https://commoncrawl.org), a separate public archive. Every result names its `source`, the date of the copy and how far that is from the date you asked for.

- Set `source` to `wayback` or `commoncrawl` to use one archive only. The default is `auto`.
- Both versions in a comparison always come from the same archive.
- Common Crawl is a sample of the web since 2013. Many pages and dates are missing, inner pages of small sites most of all.
- A first read takes about 15 seconds, because the page is looked up in the index files one request at a time.
- A page the Archive does not hold, or was asked to leave out, is not looked up in Common Crawl unless you ask for it.
- `wayback_get_site_urls` also turns to Common Crawl when the Archive does not answer. With `source: "both"` it adds the URLs only Common Crawl has: 43 for a site with 1,937 in the Wayback Machine, 3 for one with 218. That takes about a minute, because its index is read crawl by crawl. The result says how many crawls were read; the same request again reads further ones.
- Use of its data is subject to [Common Crawl's terms](https://commoncrawl.org/terms-of-use).

## Domain History

`wayback_domain_history` looks at the domain name itself. It works while the Archive refuses page reads.

- **Registration**: date, expiry, registrar and name servers, from the domain's registry through [rdap.org](https://about.rdap.org). Some country endings, such as `.de`, have no public lookup; the result then says so.
- **Certificates**: every name under the domain that had a public HTTPS certificate, from [crt.sh](https://crt.sh). This often shows old subdomains that no archive lists. Names that never had a certificate are missing. crt.sh is slow and often does not answer; the other parts still do, and asking again later usually works.
- **First capture** of the homepage in the Wayback Machine.
- When a capture or certificate is older than the registration date, the result says so. The name was then probably registered before.

These services see the domain you ask about.

## Example Usage

### With Claude

Once configured, you can ask:

- "Check if example.com is in the Wayback Machine"
- "Show me all snapshots of example.com from 2023"
- "Compare the homepage from January vs December 2023"
- "What SEO changes happened on this page between these dates?"
- "What URLs have been archived for example.com?"
- "Find all archived blog posts on moz.com"
- "How old is example.com, and which subdomains did it have?"

### Command Line

The skill's script also works by hand:

```bash
cd wayback-mcp-server/skills/wayback/scripts

# List the commands, or one command's options
node wayback.mjs help
node wayback.mjs help snapshots

# Closest capture to a date
node wayback.mjs check example.com --timestamp 2020-06-01

# One capture a year
node wayback.mjs snapshots example.com --collapse yearly

# What changed between two dates
node wayback.mjs compare example.com 2023-01-01 2023-12-31

# Archived pages of a site, as the MCP tool's full JSON
node wayback.mjs urls example.com --limit 50 --json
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

The Internet Archive [asks automated tools](https://archive.org/developers/bots.html) to identify themselves, space out their requests and honor `429 Too Many Requests`, but publishes no numbers. The best known come from [EDGI's `wayback` client](https://github.com/edgi-govdata-archiving/wayback/releases/tag/v0.5.1), whose maintainers got them from Archive staff: at most 30 index queries and 600 page reads a minute. This server stays well below them:

- Availability checks: 15/minute
- CDX queries: 10/minute
- Content fetches: 5/minute
- Common Crawl: 1/second
- Domain registries: 10/minute
- crt.sh: 5/minute

These hold for all sessions on one computer together. A request the Archive refuses is never retried:

- **Rate limited** (an ordinary 429): everything sent to the Archive stops for a minute, or for as long as its `Retry-After` header asks.
- **Blocked** as suspected bot traffic: that kind of request stops for an hour, and twice as long after each further block, up to a day. The Archive can block a network that sent very little. To have it reviewed, email info@archive.org as the refusal says; `wayback_usage_report` shows its text.

AI agents must also name their model, so every tool that sends requests takes a `model` option for the User-Agent.

Common Crawl is paused for 10 minutes when it is overloaded, and for 24 hours when it refuses.

## Request Log

Every request, and the archive's answer, is written to `requests-YYYY-MM.jsonl` in the same folder as the cache. The log includes the URLs you look up and never leaves your computer. Ask for `wayback_usage_report` to see how much was sent, what was refused and why, and how busy the server was just before.

## Requirements

- Node.js >= 20.18.1

## Related Projects

- [Model Context Protocol](https://modelcontextprotocol.io) - The protocol this server implements
- [Internet Archive](https://archive.org) - Data source for historical snapshots
- [Common Crawl](https://commoncrawl.org) - Second source for page content
- [rdap.org](https://about.rdap.org) and [crt.sh](https://crt.sh) - Domain registrations and certificates

## License

MIT - see [LICENSE](LICENSE)

## Contributing

Contributions welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) first.

---

Built by [SEO Bandwagon](https://seobandwagon.com) | Data provided by the [Internet Archive](https://archive.org)
