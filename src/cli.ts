#!/usr/bin/env node

import { WaybackClient } from './api/client.js';
import { run } from './cli/run.js';
import { getConfig } from './utils/config.js';

const client = new WaybackClient(getConfig());
await client.initialize();
const { text, code } = await run(process.argv.slice(2), client);
// Leave once the text is out, rather than when idle connections to the Archive close
process.stdout.write(text + '\n', () => process.exit(code));
