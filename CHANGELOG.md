# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Agent skill in `skills/wayback`: a self-contained script with a command for every tool and short text results; `--json` gives the full result
- `model` option on every tool that sends requests: the Archive requires AI agents to name their model in the User-Agent
- Request log: every request and the Archive's answer, in monthly files next to the cache
- `wayback_usage_report` summarizes the log: volume, refusals with the reason given, and how busy the server was before each
- When the Internet Archive refuses page reads or does not answer, pages are read from Common Crawl instead; every result names its `source`, and `source` chooses one archive
- `wayback_domain_history`: a domain's registration, the names under it that had certificates, and its first capture, with signs that it was registered before
- `source` on `wayback_get_site_urls`: Common Crawl's list of a site when the Archive refuses or on request, and `both` for the URLs only it has
- `resumeKey` option on `wayback_get_site_urls` continues a truncated result

### Changed

- Rate limits hold for all sessions on one computer together; each session used to have its own
- After a bot-traffic block, that kind of request is paused for all sessions for an hour, and twice as long after each further block, up to a day
- After an ordinary 429, everything sent to the Archive stops for all sessions for at least a minute; it used to be retried after 2 and 4 seconds
- An archived page is fetched once and shared by every tool
- The cache is one file per entry, so sessions no longer erase each other's; the old `cache.json` is not used
- Failed calls set `isError`; requests time out after 60 seconds
- Bulk check reports `failedCount`, and `isArchived: null` with an `error` for a URL it could not check
- Site URLs leave out `captureCount` and `lastCapture` when captures were not counted
- Removed options that did nothing: `includeMetadataChanges`, `analysisDepth`, `WAYBACK_CACHE_TTL`, `WAYBACK_LOG_LEVEL`
- Node.js 20.18.1 or newer is required; the HTML parser never loaded on Node 18

### Fixed

- README no longer describes an OpenClaw skill and a `wayback.js` that were never in this repository
- `wayback_analyze_changes` reports the dates of the captures it read, not the ones the index named
- Truncated site URL results no longer end in two broken rows, and set `truncated`; `wayback_research_domain` failed on them
- An end date includes that whole day; it used to stop at midnight as the day began
- `wayback_analyze_changes` uses the captures closest to each date; it only looked forward from it
- `wayback_extract_links` uses the latest capture by default, as described; it used the oldest
- `wayback_compare_snapshots` reports the captures actually served
- A failed bulk lookup is no longer reported as "not archived"
- `wayback_check_availability` and bulk check use the index when the availability service is down
- A capture that is itself an error page returns `ARCHIVED_ERROR` instead of being retried or taken for a block
- Snapshot lists and timelines set `truncated` when cut off
- `wayback_extract_links` reports the capture actually served
- Weekly timelines compare one capture a week
- `wayback_check_availability` accepts a bare domain
- Failed requests no longer report `[object Object]`; every error has a readable message
  - A Wayback Machine bot-traffic block returns `BLOCKED` at once, with no retries
  - A rate limit that outlasts the retries returns `RATE_LIMITED`
- `Retry-After` is honored, up to 60 seconds; a longer one is reported instead of retried early

## [1.1.1] - 2026-01-30

### Fixed

- `wayback_check_availability` now uses CDX API fallback for older archives
  - Fixes false negatives for sites like Geocities that exist in CDX but not Availability API
- `wayback_compare_snapshots` now correctly returns `hasChanges: false` for identical timestamps
  - Previously returned `hasChanges: true` even when comparing the same snapshot
- `wayback_get_snapshot_content` now returns the actual snapshot timestamp
  - Previously echoed back the requested timestamp even when redirected to closest match
  - Added `requestedTimestamp` and `note` fields when timestamp differs

## [1.1.0] - 2026-01-30

### Added

- New `wayback_get_site_urls` tool for site-wide URL discovery
  - Get all unique URLs archived for a domain or URL prefix
  - Supports domain, host, prefix, and exact match types
  - Date range and status code filtering
  - MIME type filtering (e.g., HTML only)
  - Subdomain extraction and path structure analysis
  - Optional capture count aggregation
- Automatic www/non-www variant checking for availability tools
  - New `checkWwwVariant` parameter (default: true)
  - `checkedVariant` field in responses shows which URL was found

### Fixed

- `wayback_bulk_check` no longer crashes with `includeSnapshotCount=true`
  - Improved error handling with `-1` for failed lookups
  - Added `snapshotCountErrors` and `snapshotCountNote` fields

## [1.0.0] - 2024-01-30

### Added

- Initial release
- 7 MCP tools for Wayback Machine interaction:
  - `wayback_check_availability` - Check archive availability
  - `wayback_get_snapshots` - List snapshots with filtering
  - `wayback_get_snapshot_content` - Fetch content with metadata
  - `wayback_compare_snapshots` - Compare two snapshots
  - `wayback_bulk_check` - Batch availability checking
  - `wayback_get_changes_timeline` - Content change timeline
  - `wayback_analyze_changes` - SEO impact analysis
- Rate limiting (15/10/5 requests per minute by endpoint)
- JSON file-based caching with TTL
- Retry logic with exponential backoff
- SEO metadata extraction using Cheerio
- TypeScript with strict mode and Zod validation
