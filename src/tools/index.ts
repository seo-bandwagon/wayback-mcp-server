import type { WaybackClient } from '../api/client.js';
import { AvailabilityApi } from '../api/availability.js';
import { CdxApi } from '../api/cdx.js';
import { SnapshotsApi } from '../api/snapshots.js';
import { DiffService } from '../api/diff.js';
import { ResearchApi } from '../api/research.js';
import { SiteUrlsApi } from '../api/site-urls.js';
import { DomainApi } from '../api/domain.js';
import { usageReport } from '../api/usage.js';
import { formatError } from '../utils/errors.js';
import {
  ERROR_CODES,
  AvailabilityQuerySchema,
  SnapshotsQuerySchema,
  SnapshotContentQuerySchema,
  CompareSnapshotsQuerySchema,
  BulkCheckQuerySchema,
  ChangesTimelineQuerySchema,
  AnalyzeChangesQuerySchema,
  SiteUrlsQuerySchema,
  SiteUrlsSourceSchema,
  PageSourceSchema
} from '../types/index.js';
import type { BulkCheckQuery, BulkCheckResponse, BulkCheckResult } from '../types/index.js';
import { z } from 'zod';

// Schema for extract links
const ExtractLinksSchema = z.object({
  url: z.string(),
  timestamp: z.string().optional(),
  includeInternal: z.boolean().optional().default(false),
  source: PageSourceSchema.optional().default('auto')
});

// Schema for research domain
const ResearchDomainSchema = z.object({
  domain: z.string(),
  pathPrefix: z.string().optional(),
  fromYear: z.number().min(1996).max(2030).optional().default(1996),
  limit: z.number().min(1).max(1000).optional().default(100),
  processLimit: z.number().min(1).max(50).optional().default(20)
});

const DomainHistorySchema = z.object({
  domain: z.string()
});

const UsageReportSchema = z.object({
  days: z.number().min(1).max(365).optional().default(7)
});

// It becomes part of an HTTP header
const ModelSchema = z.object({
  model: z.string().regex(/^[\w.:/@-]{1,80}$/, 'model must be a model ID, such as claude-opus-5-6').optional()
});

export interface Tool {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolResult {
  text: string;
  isError?: boolean;
  code?: string;
}

export interface ToolHandler {
  (args: Record<string, unknown>): Promise<ToolResult>;
}

const SOURCE_PROPERTY = {
  type: 'string',
  enum: ['auto', 'wayback', 'commoncrawl'],
  description: 'Archive to read from. auto (default): the Wayback Machine, or Common Crawl\'s copy when the Internet Archive refuses or does not answer. The result\'s source and note say which one served it and how far it is from the date asked for.'
};

const MODEL_PROPERTY = {
  type: 'string',
  description: 'The model ID you run as, such as claude-opus-5-6. The Internet Archive requires AI agents to name their model; it is sent in the User-Agent.'
};

export function createTools(client: WaybackClient): { tools: Tool[]; handlers: Map<string, ToolHandler> } {
  const availabilityApi = new AvailabilityApi(client);
  const cdxApi = new CdxApi(client);
  const snapshotsApi = new SnapshotsApi(client);
  const diffService = new DiffService(client);
  const researchApi = new ResearchApi(client);
  const siteUrlsApi = new SiteUrlsApi(client);
  const domainApi = new DomainApi(client);

  const handlers = new Map<string, ToolHandler>();

  const tools: Tool[] = [
    // 1. Check Availability
    {
      name: 'wayback_check_availability',
      description: 'Check if a URL is archived in the Wayback Machine and get the closest available snapshot. Optionally specify a target timestamp to find the nearest archive to that date.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The URL to check for availability'
          },
          timestamp: {
            type: 'string',
            description: 'Optional target timestamp (YYYYMMDDhhmmss or YYYY-MM-DD) to find closest snapshot'
          },
          checkWwwVariant: {
            type: 'boolean',
            description: 'If URL not found, also check www/non-www variant (default: true)'
          }
        },
        required: ['url']
      }
    },

    // 2. Get Snapshots
    {
      name: 'wayback_get_snapshots',
      description: 'Get a list of all archived snapshots for a URL with filtering by date range, status code, and deduplication options. Uses the CDX Server API for comprehensive results.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The URL to get snapshots for'
          },
          matchType: {
            type: 'string',
            enum: ['exact', 'prefix', 'host', 'domain'],
            description: 'URL matching type: exact (default), prefix (URL starts with), host (same host), domain (entire domain)'
          },
          from: {
            type: 'string',
            description: 'Start date (YYYY-MM-DD or YYYYMMDDhhmmss)'
          },
          to: {
            type: 'string',
            description: 'End date (YYYY-MM-DD or YYYYMMDDhhmmss)'
          },
          statusFilter: {
            type: 'string',
            enum: ['200', '2xx', '3xx', '4xx', '5xx', 'all'],
            description: 'Filter by HTTP status code (default: 200)'
          },
          collapse: {
            type: 'string',
            enum: ['none', 'daily', 'monthly', 'yearly', 'digest'],
            description: 'Deduplicate results: daily/monthly/yearly (by time), digest (by content hash)'
          },
          limit: {
            type: 'number',
            description: 'Maximum number of snapshots to return (default: 100, max: 10000)'
          }
        },
        required: ['url']
      }
    },

    // 3. Get Snapshot Content
    {
      name: 'wayback_get_snapshot_content',
      description: 'Fetch the content of a specific Wayback Machine snapshot. Returns the HTML content along with extracted metadata like title, meta description, and headings.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The original URL'
          },
          timestamp: {
            type: 'string',
            description: 'The snapshot timestamp (YYYYMMDDhhmmss)'
          },
          extractMetadata: {
            type: 'boolean',
            description: 'Extract SEO metadata (title, description, headings) - default: true'
          },
          includeRawHtml: {
            type: 'boolean',
            description: 'Include the raw HTML in response (can be large) - default: false'
          },
          maxContentLength: {
            type: 'number',
            description: 'Maximum content length to return in characters (default: 50000)'
          },
          source: SOURCE_PROPERTY
        },
        required: ['url', 'timestamp']
      }
    },

    // 4. Compare Snapshots
    {
      name: 'wayback_compare_snapshots',
      description: 'Compare two Wayback Machine snapshots to identify changes between them. Highlights differences in title, meta description, headings, content, and structure.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The URL to compare snapshots for'
          },
          timestamp1: {
            type: 'string',
            description: 'First (earlier) snapshot timestamp (YYYYMMDDhhmmss)'
          },
          timestamp2: {
            type: 'string',
            description: 'Second (later) snapshot timestamp (YYYYMMDDhhmmss)'
          },
          compareElements: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['title', 'description', 'headings', 'content', 'links', 'structure', 'all']
            },
            description: 'Elements to compare (default: all)'
          },
          showDiff: {
            type: 'boolean',
            description: 'Show detailed text diff for changed content (default: true)'
          },
          source: SOURCE_PROPERTY
        },
        required: ['url', 'timestamp1', 'timestamp2']
      }
    },

    // 5. Bulk Check
    {
      name: 'wayback_bulk_check',
      description: 'Check multiple URLs for Wayback Machine availability in a single operation. Useful for auditing site archive coverage.',
      inputSchema: {
        type: 'object',
        properties: {
          urls: {
            type: 'array',
            items: { type: 'string' },
            description: 'Array of URLs to check (max 50)'
          },
          timestamp: {
            type: 'string',
            description: 'Optional target timestamp to find closest snapshots'
          },
          includeSnapshotCount: {
            type: 'boolean',
            description: 'Include total snapshot count for each URL (slower) - default: false'
          },
          checkWwwVariant: {
            type: 'boolean',
            description: 'If URL not found, also check www/non-www variant (default: true)'
          }
        },
        required: ['urls']
      }
    },

    // 6. Changes Timeline
    {
      name: 'wayback_get_changes_timeline',
      description: 'Get a timeline of content changes for a URL. Identifies when significant changes occurred by comparing content digests across snapshots.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The URL to analyze'
          },
          from: {
            type: 'string',
            description: 'Start date (YYYY-MM-DD)'
          },
          to: {
            type: 'string',
            description: 'End date (YYYY-MM-DD)'
          },
          granularity: {
            type: 'string',
            enum: ['daily', 'weekly', 'monthly'],
            description: 'Compare one capture per day, week or month (default: monthly)'
          }
        },
        required: ['url']
      }
    },

    // 7. Analyze Changes
    {
      name: 'wayback_analyze_changes',
      description: 'Analyze what changed on a page between two dates. Automatically finds the closest snapshots and provides detailed SEO-focused analysis of the changes.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The URL to analyze'
          },
          beforeDate: {
            type: 'string',
            description: 'Date before the suspected change (YYYY-MM-DD)'
          },
          afterDate: {
            type: 'string',
            description: 'Date after the suspected change (YYYY-MM-DD)'
          },
          source: SOURCE_PROPERTY
        },
        required: ['url', 'beforeDate', 'afterDate']
      }
    },

    // 8. Get Site URLs
    {
      name: 'wayback_get_site_urls',
      description: 'Get all unique URLs archived for a domain or URL prefix. Useful for discovering site structure, finding removed pages, and conducting site-wide SEO audits.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'Domain or URL prefix (e.g., "example.com" or "example.com/blog/")'
          },
          matchType: {
            type: 'string',
            enum: ['exact', 'prefix', 'host', 'domain'],
            description: 'Scope of search: "domain" (default, includes all subdomains), "host" (single host), "prefix" (URL path prefix), "exact" (single URL)'
          },
          from: {
            type: 'string',
            description: 'Start date filter (YYYY-MM-DD or YYYYMMDDhhmmss)'
          },
          to: {
            type: 'string',
            description: 'End date filter (YYYY-MM-DD or YYYYMMDDhhmmss)'
          },
          statusFilter: {
            type: 'string',
            enum: ['200', '2xx', '3xx', '4xx', '5xx', 'all'],
            description: 'Filter by HTTP status code (default: 200)'
          },
          limit: {
            type: 'number',
            description: 'Maximum URLs to return (1-10000, default: 1000)'
          },
          includeSubdomains: {
            type: 'boolean',
            description: 'Include subdomains when matchType is "domain" (default: true)'
          },
          includeCaptureCounts: {
            type: 'boolean',
            description: 'Include capture count per URL - slower but shows first/last capture dates (default: false)'
          },
          mimeTypeFilter: {
            type: 'string',
            description: 'Filter by MIME type (e.g., "text/html" to exclude images/css/js)'
          },
          sortBy: {
            type: 'string',
            enum: ['urlkey', 'oldest', 'newest', 'captures'],
            description: 'Order of the URLs returned (default: urlkey, alphabetical). Sorting happens after fetching, so it orders the URLs found, not the whole site. newest and captures also count captures, which finds fewer URLs on heavily archived sites.'
          },
          source: {
            type: 'string',
            enum: ['auto', 'wayback', 'commoncrawl', 'both'],
            description: 'auto (default): the Wayback Machine, or Common Crawl when the Internet Archive refuses or does not answer. "both" adds the URLs only Common Crawl has, often a few percent more, and takes about a minute; the limit then holds for each archive. Common Crawl is read a few crawls at a time: the same call again reads further ones, and crawls says how many of them were read.'
          },
          resumeKey: {
            type: 'string',
            description: 'Continue a truncated result: pass the resumeKey it returned, with the same other options. Not available when captures are counted.'
          }
        },
        required: ['url']
      }
    },

    // 9. Extract Links
    {
      name: 'wayback_extract_links',
      description: 'Extract all outbound links from an archived page. Returns external domains found, useful for discovering related sites to research.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The URL to extract links from'
          },
          timestamp: {
            type: 'string',
            description: 'Snapshot timestamp (YYYYMMDDhhmmss). If not provided, uses latest snapshot.'
          },
          includeInternal: {
            type: 'boolean',
            description: 'Include internal links (same domain) - default: false'
          },
          source: SOURCE_PROPERTY
        },
        required: ['url']
      }
    },

    // 10. Research Domain
    {
      name: 'wayback_research_domain',
      description: 'Systematic domain research workflow. Fetches archived URLs, sorts by oldest first (client-side), extracts content/metadata, finds external domains to research next, and flags findings (announcements, jobs, partnerships). Note: CDX API returns URLs in alphabetical order; sorting by date is done after fetching. For large domains, use pathPrefix to narrow scope.',
      inputSchema: {
        type: 'object',
        properties: {
          domain: {
            type: 'string',
            description: 'Domain to research (e.g., "zenimax.com")'
          },
          pathPrefix: {
            type: 'string',
            description: 'Filter by URL path prefix (e.g., "/news/") - recommended for large sites'
          },
          fromYear: {
            type: 'number',
            description: 'Start from a specific year (default: 1996). Use to focus on a time period.'
          },
          limit: {
            type: 'number',
            description: 'Maximum URLs to fetch before sorting (default: 100, max: 1000)'
          },
          processLimit: {
            type: 'number',
            description: 'Maximum URLs to process for content extraction (default: 20, max: 50)'
          }
        },
        required: ['domain']
      }
    },

    // 11. Domain History
    {
      name: 'wayback_domain_history',
      description: 'When a domain name was registered and expires, its registrar, the names under it that ever had a public HTTPS certificate (often old subdomains no archive lists), and the first capture of its homepage. Points out signs that the name was registered before. Asks the domain registry (through rdap.org), crt.sh and the Internet Archive; crt.sh can take a minute. Works while page reads are blocked.',
      inputSchema: {
        type: 'object',
        properties: {
          domain: {
            type: 'string',
            description: 'Domain name (e.g., "example.com")'
          }
        },
        required: ['domain']
      }
    },

    // 12. Usage Report
    {
      name: 'wayback_usage_report',
      description: 'Report what this server has sent to the Internet Archive and its other sources and how they answered: requests per day and tool, refusals with the reason given, how busy we were before each refusal, and whether a block is in force. Reads a local log and sends nothing. Use it when a tool reports BLOCKED or RATE_LIMITED.',
      inputSchema: {
        type: 'object',
        properties: {
          days: {
            type: 'number',
            description: 'How many days back to report (default: 7, max: 365)'
          }
        }
      }
    }
  ];

  for (const tool of tools) {
    if (tool.name !== 'wayback_usage_report') tool.inputSchema.properties.model = MODEL_PROPERTY;
  }

  // Register handlers. Every call is logged, and every error comes back the same way.
  function register<S extends z.ZodTypeAny>(name: string, schema: S, run: (params: z.output<S>) => unknown): void {
    handlers.set(name, (args) => client.log.track<ToolResult>(name, async () => {
      try {
        const { model } = ModelSchema.parse(args);
        const params = schema.parse(args);
        const result = await client.asModel(model, () => run(params));
        const failedCount = (result as { failedCount?: number }).failedCount;
        return { text: JSON.stringify(result, null, 2), code: failedCount ? 'CHECKS_FAILED' : undefined };
      } catch (error) {
        const formatted = formatError(error);
        return { text: JSON.stringify(formatted, null, 2), isError: true, code: formatted.error.code };
      }
    }, result => result.code));
  }

  register('wayback_check_availability', AvailabilityQuerySchema, p => availabilityApi.checkAvailability(p));
  register('wayback_get_snapshots', SnapshotsQuerySchema, p => cdxApi.getSnapshots(p));
  register('wayback_get_snapshot_content', SnapshotContentQuerySchema, p => snapshotsApi.getSnapshotContent(p));
  register('wayback_compare_snapshots', CompareSnapshotsQuerySchema, p => diffService.compareSnapshots(p));
  register('wayback_bulk_check', BulkCheckQuerySchema, bulkCheck);
  register('wayback_get_changes_timeline', ChangesTimelineQuerySchema, p => cdxApi.getChangesTimeline(p));
  register('wayback_analyze_changes', AnalyzeChangesQuerySchema, p => diffService.analyzeChanges(p));
  register('wayback_get_site_urls', SiteUrlsQuerySchema.extend({ source: SiteUrlsSourceSchema.optional().default('auto') }), p => siteUrlsApi.getSiteUrls(p));
  register('wayback_extract_links', ExtractLinksSchema, p => researchApi.extractLinks(p));
  register('wayback_research_domain', ResearchDomainSchema, p => researchApi.researchDomain(p));
  register('wayback_domain_history', DomainHistorySchema, p => domainApi.getHistory(p.domain));
  register('wayback_usage_report', UsageReportSchema, p => usageReport(client, p.days));

  async function bulkCheck(params: BulkCheckQuery): Promise<BulkCheckResponse> {
    const checks = await availabilityApi.checkBulkAvailability(params.urls, params.timestamp, params.checkWwwVariant);

    const results: BulkCheckResult[] = [...checks].map(([url, check]) => 'error' in check
      ? { url, isArchived: null, error: check.error }
      : {
          url,
          isArchived: check.isArchived,
          closestSnapshot: check.closestSnapshot && {
            timestamp: check.closestSnapshot.timestamp,
            formattedDate: check.closestSnapshot.formattedDate,
            waybackUrl: check.closestSnapshot.url
          },
          checkedVariant: check.checkedVariant
        });

    if (params.includeSnapshotCount) {
      let refused: string | undefined;
      for (const result of results.filter(r => r.isArchived)) {
        if (refused) {
          result.error = `Snapshot not counted: ${refused}`;
          continue;
        }
        try {
          result.snapshotCount = await cdxApi.getSnapshotCount(result.checkedVariant ?? result.url);
        } catch (error) {
          const { code, message } = formatError(error).error;
          result.error = `Snapshot count failed: ${message}`;
          if (code === ERROR_CODES.BLOCKED || code === ERROR_CODES.RATE_LIMITED) refused = message;
        }
      }
    }

    const archivedCount = results.filter(r => r.isArchived).length;
    const failedCount = results.filter(r => r.isArchived === null).length;
    const checked = results.length - failedCount;
    const timestamps = results.flatMap(r => r.closestSnapshot ? [r.closestSnapshot.timestamp] : []).sort();

    return {
      totalUrls: results.length,
      archivedCount,
      notArchivedCount: checked - archivedCount,
      failedCount,
      results,
      summary: {
        archiveRate: checked > 0 ? Math.round((archivedCount / checked) * 100) : 0,
        oldestSnapshot: timestamps[0] || 'N/A',
        newestSnapshot: timestamps[timestamps.length - 1] || 'N/A'
      }
    };
  }

  return { tools, handlers };
}
