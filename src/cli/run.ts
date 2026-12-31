import { parseArgs } from 'util';
import type { ParseArgsConfig } from 'util';
import type { WaybackClient } from '../api/client.js';
import { createTools } from '../tools/index.js';
import type { Tool } from '../tools/index.js';
import { ERROR_CODES } from '../types/index.js';
import * as format from './format.js';

interface Command {
  tool: string;
  about: string;
  /** Tool options given by position; the last one takes the rest when it is a list */
  args: string[];
  /** Smaller than the tool's own, to keep results short */
  defaults?: Record<string, unknown>;
  print: (result: any, args: Record<string, unknown>) => string;
}

export const COMMANDS: Record<string, Command> = {
  check: { tool: 'wayback_check_availability', about: 'is it archived, and the capture closest to a date', args: ['url'], print: format.check },
  bulk: { tool: 'wayback_bulk_check', about: 'the same for up to 50 URLs', args: ['urls'], print: format.bulk },
  snapshots: { tool: 'wayback_get_snapshots', about: 'list captures, oldest first', args: ['url'], print: format.snapshots },
  content: { tool: 'wayback_get_snapshot_content', about: 'title, headings and text of one capture', args: ['url', 'timestamp'], defaults: { maxContentLength: 8000 }, print: format.content },
  compare: { tool: 'wayback_compare_snapshots', about: 'what differs between two captures', args: ['url', 'timestamp1', 'timestamp2'], print: format.compare },
  timeline: { tool: 'wayback_get_changes_timeline', about: 'when the page changed', args: ['url'], print: format.timeline },
  analyze: { tool: 'wayback_analyze_changes', about: 'SEO effect of the changes between two dates', args: ['url', 'beforeDate', 'afterDate'], print: format.noted },
  urls: { tool: 'wayback_get_site_urls', about: 'archived URLs of a site', args: ['url'], defaults: { limit: 200 }, print: format.urls },
  links: { tool: 'wayback_extract_links', about: 'domains a capture links to', args: ['url'], print: format.noted },
  research: { tool: 'wayback_research_domain', about: 'read a site\'s oldest pages (slow)', args: ['domain'], print: format.research },
  domain: { tool: 'wayback_domain_history', about: 'registration, past subdomains and first capture', args: ['domain'], print: format.domain },
  usage: { tool: 'wayback_usage_report', about: 'what was sent, refused or paused; sends nothing', args: [], print: format.usage }
};

interface Property {
  type: string;
  description: string;
  enum?: string[];
  items?: { enum?: string[] };
}

const properties = (tool: Tool) => Object.entries(tool.inputSchema.properties as Record<string, Property>);
const optionName = (name: string) => name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);

function usageLine(name: string, tool: Tool): string {
  const { args } = COMMANDS[name];
  const list = (arg: string) => (tool.inputSchema.properties[arg] as Property).type === 'array';
  return [name, ...args.map(arg => list(arg) ? `<${optionName(arg)}...>` : `<${optionName(arg)}>`)].join(' ');
}

function helpAll(tools: Map<string, Tool>): string {
  const lines = Object.entries(COMMANDS).map(([name, c]) => `  ${usageLine(name, tools.get(c.tool)!).padEnd(44)}${c.about}`);
  return ['Look things up in the Wayback Machine. Commands:', ...lines, '',
    'help <command> lists its options. --json prints the full result.',
    'Dates: YYYY-MM-DD or YYYYMMDDhhmmss. Exit code: 0 answered, 1 lookup failed, 2 wrong command.'].join('\n');
}

function helpOne(name: string, tool: Tool): string {
  const { args, defaults = {} } = COMMANDS[name];
  const options = properties(tool).filter(([option]) => !args.includes(option)).map(([option, p]) => {
    const values = p.enum ?? p.items?.enum;
    const value = p.type === 'boolean' ? '' : ` <${values ? values.join('|') : p.type === 'number' ? 'number' : 'text'}>`;
    const flag = `--${optionName(option)}${value}`;
    const ownDefault = option in defaults ? ` Here the default is ${defaults[option]}.` : '';
    const negative = p.type === 'boolean' && /default: true/.test(p.description) ? ` Turn off with --no-${optionName(option)}.` : '';
    return `  ${flag}\n      ${p.description}${ownDefault}${negative}`;
  });
  return [usageLine(name, tool), tool.description, '', ...options, '  --json\n      Print the full result as JSON'].join('\n');
}

/** Read the command line into the tool's own arguments */
function readArgs(name: string, tool: Tool, argv: string[]): { args: Record<string, unknown>; json: boolean; help: boolean } {
  const command = COMMANDS[name];
  const named = properties(tool).filter(([option]) => !command.args.includes(option));
  const options: NonNullable<ParseArgsConfig['options']> = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const [option, p] of named) {
    options[optionName(option)] = { type: p.type === 'boolean' ? 'boolean' : 'string', multiple: p.type === 'array' };
  }

  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, allowNegative: true });
  const help = values.help === true;
  const json = values.json === true;
  if (help) return { args: {}, json, help };

  const args: Record<string, unknown> = { ...command.defaults };
  for (const [option, p] of named) {
    const value = values[optionName(option)];
    if (value === undefined) continue;
    if (p.type === 'number' && !/^\d+$/.test(value as string)) throw new Error(`--${optionName(option)} takes a number, not "${value}"`);
    args[option] = p.type === 'number' ? Number(value) : value;
  }

  const rest = [...positionals];
  for (const arg of command.args) {
    const isList = (tool.inputSchema.properties[arg] as Property).type === 'array';
    if (rest.length === 0) throw new Error(`<${optionName(arg)}> is missing`);
    args[arg] = isList ? rest.splice(0) : rest.shift();
  }
  if (rest.length > 0) throw new Error(`Unexpected "${rest[0]}"`);
  return { args, json, help };
}

/** Run one command. The text is short by default; the lookups are the MCP tools' own. */
export async function run(argv: string[], client: WaybackClient): Promise<{ text: string; code: number }> {
  const { tools: list, handlers } = createTools(client);
  const tools = new Map(list.map(tool => [tool.name, tool]));

  const [first, ...others] = argv;
  if (first === undefined || first === 'help' || first === '--help' || first === '-h') {
    const about = others[0];
    if (about === undefined) return { text: helpAll(tools), code: first === undefined ? 2 : 0 };
    if (Object.hasOwn(COMMANDS, about)) return { text: helpOne(about, tools.get(COMMANDS[about].tool)!), code: 0 };
  }
  const name = first === 'help' ? others[0] : first;
  if (!Object.hasOwn(COMMANDS, name)) return { text: `There is no command "${name}".\n\n${helpAll(tools)}`, code: 2 };

  const command = COMMANDS[name];
  const tool = tools.get(command.tool)!;
  let input: ReturnType<typeof readArgs>;
  try {
    input = readArgs(name, tool, others);
  } catch (error) {
    return { text: `${error instanceof Error ? error.message : error}\nUsage: ${usageLine(name, tool)}  (help ${name} lists the options)`, code: 2 };
  }
  if (input.help) return { text: helpOne(name, tool), code: 0 };

  const result = await handlers.get(command.tool)!(input.args);
  const wrongInput = result.code === ERROR_CODES.INVALID_INPUT || result.code === ERROR_CODES.INVALID_TIMESTAMP;
  const code = !result.isError ? 0 : wrongInput ? 2 : 1;
  if (input.json) return { text: format.printableJson(result.text), code };

  const data = JSON.parse(result.text);
  if (wrongInput) return { text: `${data.error.message}\n(help ${name} lists the options)`, code };
  if (result.isError) return { text: format.printable(format.failure(data.error)), code };
  const text = command.print(data, input.args);
  // Common Crawl's answer hides a block, which the reader needs to know about
  const endpoint = name === 'urls' ? 'cdx' : 'content';
  const until = data.source === 'commoncrawl' && input.args.source !== 'commoncrawl' && client.getRateLimiter().pausedUntil(endpoint);
  return { text: format.printable(until ? `${format.blocked(endpoint, until)}\n${text}` : text), code };
}
